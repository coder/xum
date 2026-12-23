import { randomUUID } from "node:crypto";
import { nodeClock } from "@/node/utils/hostClock";

import { tool, type Tool } from "ai";
import type { z } from "zod";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  TaskToolResultSchema,
  TOOL_DEFINITIONS,
  buildTaskToolAgentArgsSchema,
  buildTaskToolDescription,
} from "@/common/utils/tools/toolDefinitions";
import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import {
  RUNTIME_MODE,
  runtimeModeSupportsSharedTaskWorkspace,
  type RuntimeMode,
} from "@/common/types/runtime";
import type { Result } from "@/common/types/result";
import type {
  ParallelSlotWait,
  ParallelSlotWaitEvent,
  TaskCreatedEvent,
} from "@/common/types/stream";
import {
  contextProjectSkillContentWithheld,
  toolExcludesProjectSkillContent,
} from "@/node/services/tools/projectSkillContentGate";
import {
  applyTaskReportProvenance,
  workspaceHistoryCarriesProjectSkillContent,
} from "@/node/services/tools/taskReportProvenance";
import { log } from "@/node/services/log";
import {
  ForegroundWaitBackgroundedError,
  type TaskCreateResult,
} from "@/node/services/taskService";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";

import {
  buildTaskGroupLaunches,
  type TaskGroupLaunchDescriptor,
} from "@/common/utils/tools/taskGroups";
import type { WorkspaceTurnFinalMessageRef } from "@/common/types/workspaceTurn";
import { isActiveWorkspaceTurnTaskStatus } from "@/node/services/taskHandleStore";
import type {
  WorkspaceTurnCreateArgs,
  WorkspaceTurnGroupSlot,
  WorkspaceTurnWaitResult,
} from "@/node/services/workspaceTurnManager";
import { pageTaskReportForResult } from "@/common/utils/tools/pageToolText";
import {
  emitChatEventBestEffort,
  parseToolResult,
  requireTaskService,
  requireWorkspaceTurnManager,
  requireWorkspaceId,
} from "./toolUtils";
import { getErrorMessage } from "@/common/utils/errors";
import {
  coerceThinkingLevel,
  parseThinkingInput,
  type ParsedThinkingInput,
  type ThinkingLevel,
} from "@/common/types/thinking";
import type { AvailableModel } from "@/common/types/tools";
import {
  AGENT_SPEED_SERVICE_TIERS,
  mapEffortSlug,
  type AgentSpeed,
} from "@/common/utils/ai/modelEffortSlug";
import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import { coerceNonEmptyString } from "@/node/services/taskUtils";

// Plan agent is read-only: only `explore` sub-agent tasks may be spawned. Shared by both the
// workspace-turn guard and the per-launch agent-id guard so the message can't drift between them.
const PLAN_AGENT_EXPLORE_ONLY_ERROR =
  'In the plan agent you may only spawn agentId: "explore" tasks.';

const BUILT_IN_TASK_TOOL_MARKER = Symbol("muxBuiltInTaskTool");

export function markBuiltInTaskTool<TParameters, TResult>(
  taskTool: Tool<TParameters, TResult>
): Tool<TParameters, TResult> {
  Object.defineProperty(taskTool, BUILT_IN_TASK_TOOL_MARKER, {
    value: true,
    // enumerable so object spread (wrapWithInitWait) and descriptor clones (withHooks,
    // cloneToolPreservingDescriptors, cache control) carry the marker forward to every wrapper —
    // that is what lets sibling explore task calls share the parallel reader lock downstream.
    enumerable: true,
    configurable: true,
  });
  return taskTool;
}

export function isBuiltInTaskTool(tool: Tool | undefined): boolean {
  return Boolean(
    (tool as (Tool & Record<symbol, unknown>) | undefined)?.[BUILT_IN_TASK_TOOL_MARKER] === true
  );
}

/** Resolve the parent workspace's runtime mode from the injected MUX_RUNTIME env. */
function resolveRuntimeMode(config: ToolConfiguration): RuntimeMode | undefined {
  const runtimeValue = config.xumEnv?.MUX_RUNTIME;
  return runtimeValue != null && Object.values(RUNTIME_MODE).includes(runtimeValue as RuntimeMode)
    ? (runtimeValue as RuntimeMode)
    : undefined;
}

/**
 * Whether to offer `isolation: "none"`: only where TaskService honors it — runtimes that can share
 * the parent checkout, in single-project workspaces. Multi-project workspaces run through a runtime
 * that derives every checkout from the task's own name, so TaskService refuses it there (#4411).
 */
function supportsSharedIsolation(config: ToolConfiguration): boolean {
  return (
    runtimeModeSupportsSharedTaskWorkspace(resolveRuntimeMode(config)) &&
    (config.projects?.length ?? 0) <= 1
  );
}

// The built-in desktop agent is listed only where a desktop session exists, so this hint rides
// with it instead of sitting in every exec prompt. A project or global desktop.md replaces that
// agent (see turnContextAssembler) and may not drive a GUI.
const DESKTOP_DELEGATION_HINT =
  "Delegate repeated screenshot, act and verify loops on a desktop GUI (clicking through application UIs, filling desktop app forms, visually verifying GUI state) to `desktop` instead of automating them inline. This does not apply to the `computer` tool: it controls the user's real computer, which sub-agents cannot use, so use it directly.";

const BACKGROUND_HINT = "[meant to run in the background (run_in_background=true)]";

/**
 * Build dynamic task tool description with runtime-specific workspace visibility
 * guidance and the currently available sub-agents.
 */
function buildTaskDescription(config: ToolConfiguration): string {
  const runtimeMode = resolveRuntimeMode(config);
  const baseDescription = buildTaskToolDescription(runtimeMode, {
    sharedIsolation: supportsSharedIsolation(config),
  });
  const subagents = config.availableSubagents?.filter((a) => a.subagentRunnable) ?? [];

  if (subagents.length === 0) {
    return baseDescription;
  }

  const subagentLines = subagents.map((agent) => {
    const desc = agent.description ? `: ${agent.description}` : "";
    // A hint only (Cursor plugin RFC, D12): run_in_background keeps its default.
    const hint = agent.backgroundHint === true ? ` ${BACKGROUND_HINT}` : "";
    return `- ${agent.id}${desc}${hint}`;
  });

  const desktopHint = subagents.some(
    (agent) => agent.id === "desktop" && agent.scope === "built-in"
  )
    ? `\n\n${DESKTOP_DELEGATION_HINT}`
    : "";
  return `${baseDescription}\n\nAvailable sub-agents (use \`agentId\` parameter):\n${subagentLines.join("\n")}${desktopHint}`;
}

// No speed: the tool config carries no live serviceTier for the parent turn. The parent's speed
// reaches a child through its saved chat settings (the resolver's parent fallback layers).
function buildParentRuntimeAiSettings(
  config: ToolConfiguration
): { modelString?: string; thinkingLevel?: ThinkingLevel } | undefined {
  const modelString = coerceNonEmptyString(config.xumEnv?.MUX_MODEL_STRING);
  const thinkingLevel = coerceThinkingLevel(config.xumEnv?.MUX_THINKING_LEVEL);

  if (modelString == null && thinkingLevel == null) {
    return undefined;
  }

  return {
    ...(modelString != null ? { modelString } : {}),
    ...(thinkingLevel != null ? { thinkingLevel } : {}),
  };
}

/** The configured-model catalog, or undefined when this context has none or it throws. */
function readAvailableModels(
  listAvailableModels: (() => AvailableModel[]) | undefined
): AvailableModel[] | undefined {
  try {
    return listAvailableModels?.();
  } catch (error) {
    // Same policy as models_list: log on the Node side. Without a catalog a mapped slug
    // is accepted like any provider:model string, which is never availability-checked.
    log.error("[task tool] failed to compute the model catalog", { error });
    return undefined;
  }
}

/** Error suffix naming the configured models, so a caller can retry with a valid one. */
function formatAvailableModels(available: AvailableModel[] | undefined): string {
  if (available == null || available.length === 0) return ".";
  const MAX_LISTED = 30;
  const names = available.map((entry) => entry.aliases[0] ?? entry.model);
  const more = names.length > MAX_LISTED ? `, +${names.length - MAX_LISTED} more` : "";
  return `. Configured: ${names.slice(0, MAX_LISTED).join(", ")}${more} (see models_list).`;
}

/**
 * Resolve a task `model` input: an alias or `provider:model` as the UI does, else a
 * skill's `<model>-<effort>[-fast]` slug. Throws when neither resolves.
 */
function resolveTaskModel(
  raw: string,
  listAvailableModels: (() => AvailableModel[]) | undefined
): { modelString: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier } {
  const normalized = normalizeModelInput(raw).model;
  if (normalized != null) return { modelString: normalized };
  // Skills written for other harnesses (e.g. pstack for Cursor) name models as
  // `<model>-<effort>[-fast]` slugs. Map them so a skill's per-role routing works
  // unedited, instead of failing or silently inheriting the parent's model.
  const slug = mapEffortSlug(raw);
  const available = readAvailableModels(listAvailableModels);
  // A slug is a translation guess, so it must land on a model this host can run.
  // Otherwise reject at launch with the configured models: pstack retries with the
  // closest valid option from this error, rather than starting a child that fails.
  if (slug == null || (available != null && !available.some((m) => m.model === slug.model))) {
    throw new Error(
      `task tool: ${slug == null ? "invalid" : "unavailable"} model "${raw}". ` +
        `Provide a known alias, a "provider:model" string, or "<model>-<effort>"` +
        formatAvailableModels(available)
    );
  }
  const { model: modelString, ...settings } = slug;
  return { modelString, ...settings };
}

/**
 * Parse the optional `model`/`thinking`/`speed` overrides supplied on a task launch,
 * reusing the exact parsing the UI uses (`normalizeModelInput` for model alias
 * resolution; `parseThinkingInput` for named levels OR numeric indices). Numeric
 * thinking indices stay deferred as a `ParsedThinkingInput` so they resolve
 * against the sub-agent's chosen model in `resolveTaskAISettings`. An explicit
 * `speed` wins over a slug's `-fast` suffix. Throws a descriptive error on
 * invalid input so the model can correct the call.
 *
 * Exported so the models_list tests can prove every advertised model/alias/level
 * is accepted by exactly this parser.
 */
export function parseTaskAiOverrides(
  args: { model?: string | null; thinking?: string | null; speed?: AgentSpeed | null },
  listAvailableModels?: () => AvailableModel[]
): {
  modelString?: string;
  thinkingLevel?: ParsedThinkingInput;
  serviceTier?: ServiceTier;
} {
  const overrides: {
    modelString?: string;
    thinkingLevel?: ParsedThinkingInput;
    serviceTier?: ServiceTier;
  } = {};

  if (args.model != null) {
    Object.assign(overrides, resolveTaskModel(args.model, listAvailableModels));
  }

  if (args.thinking != null) {
    const parsed = parseThinkingInput(args.thinking);
    if (parsed == null) {
      throw new Error(
        `task tool: invalid thinking "${args.thinking}". Use a level name (off, low, medium, high, xhigh, max) or a numeric index.`
      );
    }
    overrides.thinkingLevel = parsed;
  }

  if (args.speed != null) {
    overrides.serviceTier = AGENT_SPEED_SERVICE_TIERS[args.speed];
  }

  return overrides;
}

/** A workspace turn's handle names its workspace; a sub-agent's task ID is its workspace. */
interface WorkspaceTurnTaskFields {
  handleKind?: "workspace_turn";
  workspaceId?: string;
}

interface SpawnedTaskInfo extends WorkspaceTurnTaskFields {
  taskId: string;
  status: "queued" | "starting" | "running";
  modelString?: string;
  thinkingLevel?: ThinkingLevel;
  desktopOwnerWorkspaceId?: string;
}

interface PendingTaskInfo extends WorkspaceTurnTaskFields {
  taskId: string;
  status: "queued" | "starting" | "running" | "completed" | "interrupted";
  modelString?: string;
  thinkingLevel?: ThinkingLevel;
  desktopOwnerWorkspaceId?: string;
}

interface CompletedTaskInfo extends WorkspaceTurnTaskFields {
  taskId: string;
  reportMarkdown: string;
  /** The report's context carried project skill content (see taskReportProvenance). */
  carriesProjectSkillContent?: boolean;
  structuredOutput?: unknown;
  title?: string;
  /** A sub-agent's agent; a workspace turn reports none. */
  agentId?: string;
  agentType?: string;
  modelString?: string;
  thinkingLevel?: ThinkingLevel;
  desktopOwnerWorkspaceId?: string;
  messageId?: string;
  finalMessageRef?: WorkspaceTurnFinalMessageRef;
}

type ForegroundWaitOutcome =
  | { kind: "completed"; report: CompletedTaskInfo }
  | { kind: "backgrounded" }
  | { kind: "timed_out" }
  | { kind: "interrupted" }
  | { kind: "task_interrupted" }
  | { kind: "error"; error: unknown };

function buildTaskGroupId(workspaceId: string, toolCallId: string | undefined): string {
  return `task-group:${workspaceId}:${toolCallId ?? randomUUID()}`;
}

function emitTaskCreatedEvent(params: {
  config: ToolConfiguration;
  workspaceId: string;
  toolCallId: string | undefined;
  taskId: string;
}): void {
  if (!params.config.emitChatEvent || !params.config.workspaceId || !params.toolCallId) {
    return;
  }

  emitChatEventBestEffort(
    params.config,
    {
      type: "task-created",
      workspaceId: params.workspaceId,
      toolCallId: params.toolCallId,
      taskId: params.taskId,
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      timestamp: nodeClock.nowMs(),
    } satisfies TaskCreatedEvent,
    "task"
  );
}

/**
 * Shows a task(kind: "workspace") call that waits for a parallel slot, for as long as it waits.
 * A call the model made gets a parallel-slot-wait event for each place in line, and one without a
 * wait once its creation settles (`settled`); its card shows the wait in between.
 */
function parallelSlotWaitDisplay(params: {
  config: ToolConfiguration;
  workspaceId: string;
  toolCallId: string | undefined;
}): {
  onSlotWait: (wait: ParallelSlotWait) => void;
  settled: <T>(creating: Promise<T>) => Promise<T>;
} {
  const { config, workspaceId, toolCallId } = params;
  let waited = false;
  const show = (wait: ParallelSlotWait | null) => {
    if (toolCallId == null) return;
    emitChatEventBestEffort(
      config,
      {
        type: "parallel-slot-wait",
        workspaceId,
        toolCallId,
        wait,
        timestamp: nodeClock.nowMs(),
      } satisfies ParallelSlotWaitEvent,
      "task"
    );
  };
  return {
    onSlotWait: (wait) => {
      waited = true;
      show(wait);
    },
    settled: async (creating) => {
      try {
        return await creating;
      } finally {
        if (waited) show(null);
      }
    },
  };
}

/**
 * Splits a task(n) call's create settlements into the spawned tasks and the failures, both in
 * launch order (not settle order: the result and the live card's candidate labels follow it).
 * An Err becomes an Error; a rejection keeps its reason.
 */
function collectTaskGroupCreates(
  settlements: ReadonlyArray<PromiseSettledResult<Result<TaskCreateResult, string>>>
): { createdTasks: SpawnedTaskInfo[]; failures: unknown[] } {
  const createdTasks: SpawnedTaskInfo[] = [];
  const failures: unknown[] = [];
  for (const settlement of settlements) {
    if (settlement.status === "rejected") {
      failures.push(settlement.reason);
      continue;
    }
    const created = settlement.value;
    if (!created.success) {
      failures.push(new Error(created.error));
      continue;
    }
    createdTasks.push(spawnedTaskOf(created.data));
  }
  return { createdTasks, failures };
}

function spawnedTaskOf(created: TaskCreateResult): SpawnedTaskInfo {
  return {
    taskId: created.taskId,
    status: created.status,
    modelString: created.modelString,
    thinkingLevel: created.thinkingLevel,
    desktopOwnerWorkspaceId: created.desktopOwnerWorkspaceId,
  };
}

function toAggregatePendingStatus(
  statuses: ReadonlyArray<PendingTaskInfo["status"]>
): "queued" | "starting" | "running" {
  if (statuses.every((status) => status === "queued")) return "queued";
  if (statuses.every((status) => status === "starting")) return "starting";
  return "running";
}

function serializeCompletedReport(report: CompletedTaskInfo) {
  // A foreground result holds the first page of a long report, like task_await does; the
  // note names the task_await call that reads the next page.
  const page = pageTaskReportForResult(report.taskId, report.reportMarkdown, undefined);
  return {
    taskId: report.taskId,
    reportMarkdown: page.text,
    nextCharOffset: page.nextCharOffset,
    note: page.note,
    ...(report.carriesProjectSkillContent === true ? { carriesProjectSkillContent: true } : {}),
    structuredOutput: report.structuredOutput,
    title: report.title,
    agentId: report.agentId,
    agentType: report.agentType,
    modelString: report.modelString,
    thinkingLevel: report.thinkingLevel,
    desktopOwnerWorkspaceId: report.desktopOwnerWorkspaceId,
    handleKind: report.handleKind,
    workspaceId: report.workspaceId,
    messageId: report.messageId,
    finalMessageRef: report.finalMessageRef,
  };
}

/** The first page of a foreground workspace turn's report, plus any supersede note. */
function pageWorkspaceTurnReport(
  taskId: string,
  reportMarkdown: string,
  supersedeNote: string | undefined
): { reportMarkdown: string; nextCharOffset?: number; note?: string } {
  const page = pageTaskReportForResult(taskId, reportMarkdown, undefined);
  const notes = [supersedeNote, page.note].filter((note) => note != null);
  return {
    reportMarkdown: page.text,
    nextCharOffset: page.nextCharOffset,
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}

function serializeCompletedReports(reports: readonly CompletedTaskInfo[]) {
  return reports.map(serializeCompletedReport);
}

function buildBackgroundStartNote(taskCount: number): string {
  return taskCount === 1
    ? "Task started in background. Use task_await to monitor progress."
    : "Tasks started in background. Use task_await to monitor progress.";
}

function buildForegroundContinuationNote(
  taskCount: number,
  reason: "backgrounded" | "timed_out"
): string {
  if (reason === "backgrounded") {
    return taskCount === 1
      ? "Task sent to background because a new message was queued. Use task_await to monitor progress."
      : "Tasks were sent to background because a new message was queued. Use task_await to monitor progress.";
  }

  return taskCount === 1
    ? "Task exceeded foreground wait limit and continues running in background. Use task_await to monitor progress."
    : "Tasks exceeded the foreground wait limit and continue running in background. Use task_await to monitor progress.";
}

function buildInterruptedTaskNote(taskCount: number): string {
  return taskCount === 1
    ? "Task was interrupted before reporting. Use task_await to inspect the final task state."
    : "Some tasks were interrupted before reporting. Use task_await to inspect the final task states.";
}

function buildPendingTaskResult(params: {
  tasks: readonly PendingTaskInfo[];
  note: string;
  reports?: readonly CompletedTaskInfo[];
  forceGrouped?: boolean;
}): z.infer<typeof TaskToolResultSchema> {
  const status = toAggregatePendingStatus(params.tasks.map((task) => task.status));
  const serializedReports =
    params.reports && params.reports.length > 0
      ? serializeCompletedReports(params.reports)
      : undefined;

  if (params.tasks.length === 1 && !params.forceGrouped) {
    const task = params.tasks[0];
    return {
      status,
      taskId: task.taskId,
      modelString: task.modelString,
      thinkingLevel: task.thinkingLevel,
      desktopOwnerWorkspaceId: task.desktopOwnerWorkspaceId,
      note: params.note,
    };
  }

  return {
    status,
    taskIds: params.tasks.map((task) => task.taskId),
    tasks: params.tasks.map((task) => ({
      taskId: task.taskId,
      status: task.status,
      handleKind: task.handleKind,
      workspaceId: task.workspaceId,
      modelString: task.modelString,
      thinkingLevel: task.thinkingLevel,
      desktopOwnerWorkspaceId: task.desktopOwnerWorkspaceId,
    })),
    note: params.note,
    ...(serializedReports ? { reports: serializedReports } : {}),
  };
}

function buildCompletedTaskResult(params: {
  reports: readonly CompletedTaskInfo[];
}): z.infer<typeof TaskToolResultSchema> {
  const serializedReports = serializeCompletedReports(params.reports);
  if (serializedReports.length === 1) {
    const report = serializedReports[0];
    return {
      status: "completed",
      taskId: report.taskId,
      reportMarkdown: report.reportMarkdown,
      nextCharOffset: report.nextCharOffset,
      note: report.note,
      ...(report.carriesProjectSkillContent === true ? { carriesProjectSkillContent: true } : {}),
      structuredOutput: report.structuredOutput,
      title: report.title,
      agentId: report.agentId,
      agentType: report.agentType,
      modelString: report.modelString,
      thinkingLevel: report.thinkingLevel,
      desktopOwnerWorkspaceId: report.desktopOwnerWorkspaceId,
    };
  }

  return {
    status: "completed",
    taskIds: serializedReports.map((report) => report.taskId),
    reports: serializedReports,
    // The grouped result is classified as a whole (one carrying report taints it).
    ...(serializedReports.some((report) => report.carriesProjectSkillContent === true)
      ? { carriesProjectSkillContent: true }
      : {}),
  };
}

function normalizePendingTaskStatuses(params: {
  taskService: ReturnType<typeof requireTaskService>;
  createdTasks: readonly SpawnedTaskInfo[];
  completedReports?: readonly CompletedTaskInfo[];
}): PendingTaskInfo[] {
  const completedReportsByTaskId = new Map(
    (params.completedReports ?? []).map((report) => [report.taskId, report])
  );
  return params.createdTasks.map((createdTask) => {
    const completedReport = completedReportsByTaskId.get(createdTask.taskId);
    if (completedReport) {
      return {
        taskId: createdTask.taskId,
        status: "completed",
        modelString: completedReport.modelString ?? createdTask.modelString,
        thinkingLevel: completedReport.thinkingLevel ?? createdTask.thinkingLevel,
        desktopOwnerWorkspaceId: createdTask.desktopOwnerWorkspaceId,
      };
    }

    const currentStatus =
      params.taskService.getAgentTaskStatus(createdTask.taskId) ?? createdTask.status;
    return {
      taskId: createdTask.taskId,
      status:
        currentStatus === "queued"
          ? "queued"
          : currentStatus === "starting"
            ? "starting"
            : currentStatus === "interrupted"
              ? "interrupted"
              : "running",
      modelString: createdTask.modelString,
      thinkingLevel: createdTask.thinkingLevel,
      desktopOwnerWorkspaceId: createdTask.desktopOwnerWorkspaceId,
    };
  });
}

/**
 * Refusal for a spawn from a turn that must not carry project skill content
 * while its context holds some: the child's request is outside this turn's
 * consent gate, so the content would reach a model the routed request withheld
 * it from.
 */
export const TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR =
  "This turn's context holds project skill content that Project Trust does not allow to leave the workspace; a subagent cannot be started from it. Restore Project Trust or start the subagent from a turn that has not read project skills.";

function taskAttentionPolicy(
  runInBackground: boolean | null | undefined
): "notify_on_terminal" | "blocking_until_terminal" {
  return runInBackground === true ? "notify_on_terminal" : "blocking_until_terminal";
}

/**
 * UI-only signal: exposes the spawned task IDs once every create of the call settled.
 */
function announceCreatedTasks(
  config: ToolConfiguration,
  workspaceId: string,
  toolCallId: string,
  tasks: readonly SpawnedTaskInfo[]
): void {
  for (const task of tasks) {
    emitTaskCreatedEvent({ config, workspaceId, toolCallId, taskId: task.taskId });
  }
}

type WorkspaceTurnManagerOf = ReturnType<typeof requireWorkspaceTurnManager>;

/** The candidate turns a group call created, in candidate order. */
interface CreatedWorkspaceTurn {
  taskId: string;
  workspaceId: string;
  status: "queued" | "running";
}

function workspaceTurnTaskOf(turn: CreatedWorkspaceTurn): SpawnedTaskInfo {
  return {
    taskId: turn.taskId,
    status: turn.status,
    handleKind: "workspace_turn",
    workspaceId: turn.workspaceId,
  };
}

function workspaceTurnReportOf(
  turn: CreatedWorkspaceTurn,
  report: WorkspaceTurnWaitResult
): CompletedTaskInfo {
  return {
    taskId: turn.taskId,
    reportMarkdown: report.reportMarkdown,
    title: report.title,
    handleKind: "workspace_turn",
    workspaceId: report.workspaceId,
    messageId: report.messageId,
    finalMessageRef: report.finalMessageRef,
  };
}

/** A candidate's foreground wait, as the sub-agent group classifies its waits. */
async function waitForWorkspaceTurnCandidate(
  manager: WorkspaceTurnManagerOf,
  workspaceId: string,
  turn: CreatedWorkspaceTurn,
  abortSignal: AbortSignal | undefined
): Promise<ForegroundWaitOutcome> {
  try {
    const report = await manager.waitForWorkspaceTurn(turn.taskId, {
      abortSignal,
      requestingWorkspaceId: workspaceId,
      backgroundOnMessageQueued: true,
    });
    return { kind: "completed", report: workspaceTurnReportOf(turn, report) };
  } catch (error: unknown) {
    if (abortSignal?.aborted) return { kind: "interrupted" };
    if (error instanceof ForegroundWaitBackgroundedError) return { kind: "backgrounded" };
    if (getErrorMessage(error) === "Timed out waiting for workspace turn") {
      return { kind: "timed_out" };
    }
    // An interrupted or failed candidate is settled: the group can still return.
    if (await settledWithoutAnswer(manager, workspaceId, turn.taskId)) {
      return { kind: "task_interrupted" };
    }
    return { kind: "error", error };
  }
}

/** Whether a candidate whose wait failed has settled (interrupted, e.g. archived, or failed). */
async function settledWithoutAnswer(
  manager: WorkspaceTurnManagerOf,
  workspaceId: string,
  taskId: string
): Promise<boolean> {
  const record = await manager.getWorkspaceTurnRecord(workspaceId, taskId);
  return record != null && !isActiveWorkspaceTurnTaskStatus(record.status);
}

/**
 * A settled group's one result: every candidate's report, and each candidate without one named
 * interrupted. Every member of `outcomes` is "completed" or "task_interrupted".
 */
function buildSettledWorkspaceTurnGroupResult(
  tasks: readonly SpawnedTaskInfo[],
  outcomes: readonly ForegroundWaitOutcome[]
): unknown {
  const reports = outcomes.flatMap((outcome) =>
    outcome.kind === "completed" ? [outcome.report] : []
  );
  if (reports.length === tasks.length) {
    return parseToolResult(TaskToolResultSchema, buildCompletedTaskResult({ reports }), "task");
  }
  const settled = tasks.map((task, index) => ({
    ...task,
    status:
      outcomes[index].kind === "completed" ? ("completed" as const) : ("interrupted" as const),
  }));
  return buildGroupedPendingResult(settled, buildInterruptedTaskNote(tasks.length), reports);
}

interface WorkspaceTurnGroupParams {
  config: ToolConfiguration;
  manager: WorkspaceTurnManagerOf;
  taskService: ReturnType<typeof requireTaskService>;
  workspaceId: string;
  groupId: string;
  launches: readonly TaskGroupLaunchDescriptor[];
  createArgs: (prompt: string, bestOf: WorkspaceTurnGroupSlot) => WorkspaceTurnCreateArgs;
  runInBackground: boolean;
  abortSignal: AbortSignal | undefined;
  /** The call's card while a candidate waits for a parallel slot. */
  slotWait: ReturnType<typeof parallelSlotWaitDisplay>;
}

/**
 * task(kind: "workspace", n > 1): n new workspaces, one candidate turn each, as one best-of group.
 * The group reaches its creator once, after the last candidate settled: here when this call waits,
 * else through task_await and the wake, which hold every candidate until the group settled
 * (WorkspaceTurnManager.getWorkspaceTurnGroup).
 */
async function runWorkspaceTurnGroup(params: WorkspaceTurnGroupParams): Promise<unknown> {
  const { created, failures } = await createWorkspaceTurnCandidates(params);
  const tasks = created.map(workspaceTurnTaskOf);
  if (failures.length > 0) {
    if (created.length === 0) throw failures[0];
    const note =
      `Grouped task creation spawned ${created.length} of ${params.launches.length} task(s); ${failures.length} failed: ${getErrorMessage(failures[0])}. ` +
      "Use task_await on the returned task metadata before retrying, or you may duplicate work.";
    return buildGroupedPendingResult(tasks, note);
  }
  if (params.runInBackground) {
    return buildGroupedPendingResult(tasks, buildBackgroundStartNote(tasks.length));
  }
  return await waitForWorkspaceTurnGroup(params, created, tasks);
}

function buildGroupedPendingResult(
  tasks: PendingTaskInfo[],
  note: string,
  reports?: CompletedTaskInfo[]
): unknown {
  return parseToolResult(
    TaskToolResultSchema,
    buildPendingTaskResult({ tasks, reports, note, forceGrouped: true }),
    "task"
  );
}

/** Creates every candidate at once; a failed one leaves the others running. */
async function createWorkspaceTurnCandidates(
  params: WorkspaceTurnGroupParams
): Promise<{ created: CreatedWorkspaceTurn[]; failures: unknown[] }> {
  const waits = frontOfLineSlotWaits(params.slotWait.onSlotWait);
  const settlements = await params.slotWait.settled(
    Promise.allSettled(
      params.launches.map(async (launch) => {
        // Until this create settles its candidate is no member, so the group holds every result.
        using _creating = params.manager.beginWorkspaceTurnGroupCreate(
          params.workspaceId,
          params.groupId
        );
        try {
          // Over maxParallelAgentTasks a candidate waits for a slot as a lone turn does, so the
          // candidates that fit start now and the rest as slots free.
          return await params.manager.createWorkspaceTurnWhenSlotFree({
            ...params.createArgs(launch.prompt, {
              groupId: params.groupId,
              index: launch.index,
              total: launch.total,
            }),
            abortSignal: params.abortSignal,
            onSlotWait: waits.of(launch.index),
          });
        } finally {
          waits.settled(launch.index);
        }
      })
    )
  );
  const created: CreatedWorkspaceTurn[] = [];
  const failures: unknown[] = [];
  for (const settlement of settlements) {
    if (settlement.status === "rejected") failures.push(settlement.reason);
    else if (!settlement.value.success) failures.push(new Error(settlement.value.error));
    else
      created.push({
        ...settlement.value.data,
        status: settlement.value.data.status === "queued" ? "queued" : "running",
      });
  }
  return { created, failures };
}

/**
 * One display for a group's slot waits: it shows the waiting candidate nearest the front of the
 * line. parallelSlotWaitDisplay clears it once every create settled.
 */
function frontOfLineSlotWaits(show: (wait: ParallelSlotWait) => void) {
  const waits = new Map<number, ParallelSlotWait>();
  const showFront = () => {
    const front = [...waits.values()].sort((a, b) => a.place - b.place)[0];
    if (front != null) show(front);
  };
  return {
    of: (index: number) => (wait: ParallelSlotWait) => {
      waits.set(index, wait);
      showFront();
    },
    settled: (index: number) => {
      if (waits.delete(index)) showFront();
    },
  };
}

/**
 * Each candidate's report classified by the workspace it ran in, as a lone turn's is. Read once
 * the group settled: a verdict taken while another candidate still ran could miss a revocation.
 */
async function withGroupReportProvenance(
  config: ToolConfiguration,
  outcomes: readonly ForegroundWaitOutcome[]
): Promise<ForegroundWaitOutcome[]> {
  const carried = await Promise.all(
    outcomes.map(
      async (outcome) =>
        outcome.kind === "completed" &&
        (await workspaceHistoryCarriesProjectSkillContent(config, outcome.report.workspaceId))
    )
  );
  // Trust is read last, right before the reports go into the result.
  const excludes = await toolExcludesProjectSkillContent(config);
  return outcomes.map((outcome, index) =>
    outcome.kind === "completed"
      ? {
          ...outcome,
          report: applyTaskReportProvenance(outcome.report, { carries: carried[index], excludes }),
        }
      : outcome
  );
}

/** The foreground wait: one result for the whole group, never a report before it settled. */
async function waitForWorkspaceTurnGroup(
  params: WorkspaceTurnGroupParams,
  created: readonly CreatedWorkspaceTurn[],
  tasks: SpawnedTaskInfo[]
): Promise<unknown> {
  const outcomes = await Promise.all(
    created.map((turn) =>
      waitForWorkspaceTurnCandidate(params.manager, params.workspaceId, turn, params.abortSignal)
    )
  );
  if (outcomes.some((outcome) => outcome.kind === "interrupted")) {
    throw new Error("Interrupted");
  }
  const failure = outcomes.find(
    (outcome): outcome is Extract<ForegroundWaitOutcome, { kind: "error" }> =>
      outcome.kind === "error"
  );
  if (failure) throw failure.error;
  if (
    outcomes.every((outcome) => outcome.kind === "completed" || outcome.kind === "task_interrupted")
  ) {
    // Every candidate settled: the group returns now, its interrupted candidates named so.
    return buildSettledWorkspaceTurnGroupResult(
      tasks,
      await withGroupReportProvenance(params.config, outcomes)
    );
  }
  return await continueWorkspaceTurnGroupInBackground(params, created, tasks, outcomes);
}

/**
 * Some candidate still runs: no report goes out before the group settled. Every candidate then
 * wakes this creator with its group, a finished one too: its result went to this call's wait, so
 * it owed no wake, and this call returns no report.
 */
async function continueWorkspaceTurnGroupInBackground(
  params: WorkspaceTurnGroupParams,
  created: readonly CreatedWorkspaceTurn[],
  tasks: SpawnedTaskInfo[],
  outcomes: readonly ForegroundWaitOutcome[]
): Promise<unknown> {
  await Promise.all(
    created.map((turn) =>
      params.taskService.markBackgroundWorkNotifyOnTerminal?.(turn.taskId, params.workspaceId)
    )
  );
  const backgrounded = outcomes.some((outcome) => outcome.kind === "backgrounded");
  return buildGroupedPendingResult(
    tasks,
    buildForegroundContinuationNote(tasks.length, backgrounded ? "backgrounded" : "timed_out")
  );
}

/** A new workspace's desktop has the sub-agent default; an existing one keeps its own. */
function newWorkspaceTurnDesktop(
  mode: "new" | "fork" | "existing",
  desktop: "shared" | "isolated" | null | undefined,
  agentId: string | null | undefined
): "shared" | "isolated" | undefined {
  if (mode !== "new") return undefined;
  return desktop ?? (agentId === "desktop" ? "shared" : undefined);
}

export const createTaskTool: ToolFactory = (config: ToolConfiguration) => {
  // Only advertise the `isolation` parameter where sharing the parent checkout is supported (see
  // supportsSharedIsolation). Elsewhere the field is omitted from the schema entirely, so it never
  // enters LLM context.
  const inputSchema = buildTaskToolAgentArgsSchema({
    includeIsolation: supportsSharedIsolation(config),
  });
  const taskTool = tool({
    description: buildTaskDescription(config),
    inputSchema,
    execute: async (args, options): Promise<unknown> => {
      const { abortSignal, toolCallId } = options;
      // Defensive: tool() should have already validated args via inputSchema,
      // but keep runtime validation here to preserve type-safety.
      const parsedArgs = TOOL_DEFINITIONS.task.schema.safeParse(args);
      if (!parsedArgs.success) {
        const keys =
          args && typeof args === "object" ? Object.keys(args as Record<string, unknown>) : [];
        log.warn(
          "[task tool] Unexpected input validation failure (should have been caught by AI SDK)",
          {
            issues: parsedArgs.error.issues,
            keys,
          }
        );
        throw new Error(`task tool input validation failed: ${parsedArgs.error.message}`);
      }
      const validatedArgs = parsedArgs.data;
      if (abortSignal?.aborted) {
        throw new Error("Interrupted");
      }

      const {
        kind,
        agentId,
        subagent_type,
        prompt,
        title,
        run_in_background,
        n,
        model,
        thinking,
        speed,
        isolation,
        desktop,
        workspace,
      } = validatedArgs;

      // Explicit per-launch model/thinking/speed overrides. Omitted by default so delegated work
      // inherits the parent's live settings unless the caller requests an override.
      const aiOverrides = parseTaskAiOverrides(
        { model, thinking, speed },
        config.listAvailableModels
      );

      const workspaceId = requireWorkspaceId(config, "task");
      const taskService = requireTaskService(config, "task");
      const workspaceTurnManager = requireWorkspaceTurnManager(config, "task");

      const parentRuntimeAiSettings = buildParentRuntimeAiSettings(config);
      const attentionPolicy = taskAttentionPolicy(run_in_background);

      // Provenance of the launch (sub-agent or workspace turn): project skill
      // content in this turn's context (request rows, or a read earlier in
      // this stream — inside a PTC program too, observed at the tool's return)
      // reaches the target through its prompt. A turn that must not carry it
      // refuses; under trust the sub-agent's opening row is stamped so its own
      // provenance tracking inherits it.
      const contextCarriesProjectSkillContent =
        config.memoryWriteCarriesProjectSkillContent === true ||
        config.projectSkillContentInContext?.() === true;
      if (await contextProjectSkillContentWithheld(config)) {
        throw new Error(TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR);
      }

      if (config.planFileOnly && kind === "workspace") {
        throw new Error(PLAN_AGENT_EXPLORE_ONLY_ERROR);
      }

      if (kind === "workspace") {
        const target: NonNullable<typeof workspace> = workspace ?? {};
        const workspaceMode = target.mode ?? "new";
        const workspaceDesktop = newWorkspaceTurnDesktop(workspaceMode, desktop, agentId);
        const workspaceTurnArgs = (
          turnPrompt: string,
          bestOf?: WorkspaceTurnGroupSlot
        ): WorkspaceTurnCreateArgs => ({
          ownerWorkspaceId: workspaceId,
          prompt: turnPrompt,
          title,
          ...(contextCarriesProjectSkillContent ? { carriesProjectSkillContent: true } : {}),
          // Agent mode for the launched turn (e.g. "plan"); createWorkspaceTurn defaults to exec.
          ...(agentId != null ? { agentId } : {}),
          ...(aiOverrides.modelString != null ? { modelString: aiOverrides.modelString } : {}),
          ...(aiOverrides.thinkingLevel != null
            ? { thinkingLevel: aiOverrides.thinkingLevel }
            : {}),
          serviceTier: aiOverrides.serviceTier,
          ...(parentRuntimeAiSettings != null ? { parentRuntimeAiSettings } : {}),
          isolation,
          attentionPolicy,
          workspace: {
            mode: workspaceMode,
            ...(target.workspaceId != null ? { workspaceId: target.workspaceId } : {}),
            ...(target.branchName != null ? { branchName: target.branchName } : {}),
            ...(target.trunkBranch != null ? { trunkBranch: target.trunkBranch } : {}),
            ...(target.queueDispatchMode != null
              ? { queueDispatchMode: target.queueDispatchMode }
              : {}),
            ...(target.disposable != null ? { disposable: target.disposable } : {}),
          },
          desktop: workspaceDesktop,
          bestOf,
        });
        const workspaceLaunches = buildTaskGroupLaunches({ prompt, n });
        if (workspaceLaunches.length > 1) {
          return await runWorkspaceTurnGroup({
            config,
            manager: workspaceTurnManager,
            taskService,
            workspaceId,
            groupId: buildTaskGroupId(workspaceId, toolCallId),
            launches: workspaceLaunches,
            createArgs: workspaceTurnArgs,
            runInBackground: run_in_background === true,
            abortSignal,
            slotWait: parallelSlotWaitDisplay({ config, workspaceId, toolCallId }),
          });
        }
        // The call holds its turn's wake while it runs: no wake may announce a handle before this
        // call returned it, and a bash-only call prints the result itself.
        using wakeHold = workspaceTurnManager.holdWorkspaceTurnWakes(workspaceId);
        const slotWait = parallelSlotWaitDisplay({ config, workspaceId, toolCallId });
        const created = await slotWait.settled(
          workspaceTurnManager.createWorkspaceTurnWhenSlotFree({
            ...workspaceTurnArgs(prompt),
            wakeHold,
            // A turn over maxParallelAgentTasks waits for a slot before anything is created, as a
            // sub-agent queues; interrupting this call ends the wait.
            abortSignal,
            onSlotWait: slotWait.onSlotWait,
          })
        );
        if (!created.success) {
          throw new Error(created.error);
        }
        // Announce the probable quiet supersession at creation time so the
        // owner is not surprised when its old handle settles interrupted
        // without a separate wake. Pending (queued/running) results carry the
        // forward-looking note; the foreground terminal result carries a
        // past-tense equivalent because the old handle's suppressed wake means
        // this result is the owner's only notification about that handle.
        const supersedeNote =
          created.data.maySupersedeTaskId != null
            ? ` Queued behind your active turn ${created.data.maySupersedeTaskId}; at the target's next tool boundary this follow-up may supersede it — if so, ${created.data.maySupersedeTaskId} settles as interrupted quietly (no separate wake) and this new handle carries the workspace's continuation.`
            : "";
        const completedSupersedeNote =
          created.data.maySupersedeTaskId != null
            ? `This follow-up was queued behind your earlier turn ${created.data.maySupersedeTaskId}; if it cut that turn at a tool boundary, ${created.data.maySupersedeTaskId} settled as interrupted quietly (no separate wake) and this result carries the workspace's continuation.`
            : undefined;
        const pendingResult = {
          status: created.data.status,
          taskId: created.data.taskId,
          workspaceId: created.data.workspaceId,
          handleKind: "workspace_turn" as const,
          note: buildBackgroundStartNote(1) + supersedeNote,
        };
        if (run_in_background) {
          return parseToolResult(TaskToolResultSchema, pendingResult, "task");
        }

        try {
          const report = await workspaceTurnManager.waitForWorkspaceTurn(created.data.taskId, {
            abortSignal,
            requestingWorkspaceId: workspaceId,
            backgroundOnMessageQueued: true,
          });
          const targetWorkspaceId = report.workspaceId ?? created.data.workspaceId;
          // The turn ran in the target workspace: its active segment is the
          // report's context. Provenance applies before paging, so a withheld
          // report is what the first page (and task_await's later pages) carry.
          const gatedReport = applyTaskReportProvenance(
            { reportMarkdown: report.reportMarkdown, title: report.title },
            {
              carries: await workspaceHistoryCarriesProjectSkillContent(config, targetWorkspaceId),
              excludes: await toolExcludesProjectSkillContent(config),
            }
          );
          return parseToolResult(
            TaskToolResultSchema,
            {
              status: "completed" as const,
              taskId: created.data.taskId,
              workspaceId: targetWorkspaceId,
              handleKind: "workspace_turn" as const,
              title: gatedReport.title,
              ...(gatedReport.carriesProjectSkillContent === true
                ? { carriesProjectSkillContent: true }
                : {}),
              messageId: report.messageId,
              finalMessageRef: report.finalMessageRef,
              ...pageWorkspaceTurnReport(
                created.data.taskId,
                gatedReport.reportMarkdown,
                completedSupersedeNote
              ),
            },
            "task"
          );
        } catch (error: unknown) {
          if (abortSignal?.aborted) {
            throw new Error("Interrupted");
          }
          if (error instanceof ForegroundWaitBackgroundedError) {
            return parseToolResult(
              TaskToolResultSchema,
              {
                ...pendingResult,
                note: buildForegroundContinuationNote(1, "backgrounded") + supersedeNote,
              },
              "task"
            );
          }
          const errorMessage = getErrorMessage(error);
          if (errorMessage === "Timed out waiting for workspace turn") {
            // The foreground wait exceeded its budget but the workspace turn keeps running. Make it
            // non-blocking so the owner's stream-end does not re-force a task_await; Xum wakes the
            // owner with the terminal output instead.
            await taskService.markBackgroundWorkNotifyOnTerminal?.(
              created.data.taskId,
              workspaceId
            );
            return parseToolResult(
              TaskToolResultSchema,
              {
                ...pendingResult,
                note: buildForegroundContinuationNote(1, "timed_out") + supersedeNote,
              },
              "task"
            );
          }
          throw error;
        }
      }

      const requestedAgentId =
        typeof agentId === "string" && agentId.trim().length > 0 ? agentId : subagent_type;
      if (!requestedAgentId) {
        throw new Error("task tool input validation failed: expected agent task args");
      }

      const taskGroupLaunches = buildTaskGroupLaunches({ prompt, n });
      const taskGroupCount = taskGroupLaunches.length;
      const taskGroupId =
        taskGroupCount > 1 ? buildTaskGroupId(workspaceId, toolCallId) : undefined;

      // Nested task spawning is allowed and enforced via maxTaskNestingDepth in TaskService
      // (and by tool policy at/over the depth limit).

      // Plan agent is explicitly non-executing. Allow only read-only exploration tasks.
      if (config.planFileOnly && requestedAgentId !== "explore") {
        throw new Error(PLAN_AGENT_EXPLORE_ONLY_ERROR);
      }

      // Parent runtime model and thinking are forwarded as a low-priority fallback so
      // unconfigured delegated runs still inherit the parent's live model. Do not
      // restore the previous top-priority forwarding through explicit task args.
      // Every create starts in this one synchronous pass, so tree-lock order (and the createdAt
      // and queue order behind it) is launch order. Each create holds its locks only until its
      // child's first turn is admitted, so the children's first sends overlap. The async mapper
      // turns a synchronous throw into a rejection, so no started create is left unobserved.
      // Trust is re-read right before the launch: a revocation while this call
      // awaited must not let the group ship the project-derived prompt (possibly
      // to another provider). Every create starts in the synchronous pass below,
      // so no later check point exists.
      if (await contextProjectSkillContentWithheld(config)) {
        throw new Error(TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR);
      }
      const creates = taskGroupLaunches.map(async (launch) =>
        taskService.create({
          parentWorkspaceId: workspaceId,
          kind: "agent",
          agentId: requestedAgentId,
          // Legacy alias (persisted for older clients / on-disk compatibility).
          agentType: requestedAgentId,
          prompt: launch.prompt,
          title,
          ...(contextCarriesProjectSkillContent ? { carriesProjectSkillContent: true } : {}),
          ...(aiOverrides.modelString != null ? { modelString: aiOverrides.modelString } : {}),
          ...(aiOverrides.thinkingLevel != null
            ? { thinkingLevel: aiOverrides.thinkingLevel }
            : {}),
          serviceTier: aiOverrides.serviceTier,
          ...(isolation != null ? { isolation } : {}),
          ...(desktop != null ? { desktop } : {}),
          ...(parentRuntimeAiSettings != null ? { parentRuntimeAiSettings } : {}),
          attentionPolicy,
          abortSignal,
          bestOf:
            taskGroupId != null
              ? {
                  groupId: taskGroupId,
                  index: launch.index,
                  total: launch.total,
                }
              : undefined,
        })
      );

      // An abort (the parent's Stop) does not wait for the children's first sends: the Stop's
      // cascade runs only once this turn ended, so waiting would let every admitted child reach
      // its provider. Each create still short of its gate refuses on the aborted signal, and each
      // one past it writes its row before the cascade's snapshot (both hold the global mutex).
      const created = await raceWithAbortAndTimeout(Promise.allSettled(creates), {
        signal: abortSignal,
      });
      if (created.kind !== "ok") {
        throw new Error("Interrupted");
      }
      const { createdTasks, failures } = collectTaskGroupCreates(created.value);
      announceCreatedTasks(config, workspaceId, toolCallId, createdTasks);

      // A stop-latch refusal without an abort (a queued workspace-turn handle's task_stop) is
      // reported like any failed create, so the spawned children are listed.
      if (failures.length > 0) {
        if (createdTasks.length === 0) {
          throw failures[0];
        }
        return parseToolResult(
          TaskToolResultSchema,
          buildPendingTaskResult({
            tasks: createdTasks,
            note:
              `Grouped task creation spawned ${createdTasks.length} of ${taskGroupCount} task(s); ${failures.length} failed: ${getErrorMessage(failures[0])}. ` +
              "Use task_await on the returned task metadata before retrying, or you may duplicate work.",
            forceGrouped: taskGroupCount > 1,
          }),
          "task"
        );
      }

      if (run_in_background) {
        return parseToolResult(
          TaskToolResultSchema,
          buildPendingTaskResult({
            tasks: createdTasks,
            note: buildBackgroundStartNote(createdTasks.length),
            forceGrouped: taskGroupCount > 1,
          }),
          "task"
        );
      }

      const waitOutcomes = await Promise.all(
        createdTasks.map(async (createdTask): Promise<ForegroundWaitOutcome> => {
          try {
            const report = await taskService.waitForAgentReport(createdTask.taskId, {
              abortSignal,
              requestingWorkspaceId: workspaceId,
              backgroundOnMessageQueued: true,
            });

            // Provenance persisted with the report (TaskService reads a legacy
            // report of unknown provenance as carrying): withheld when this turn
            // excludes project skill content, stamped otherwise.
            const classified = applyTaskReportProvenance(
              {
                reportMarkdown: report.reportMarkdown,
                title: report.title,
                structuredOutput: report.structuredOutput,
              },
              {
                carries: report.carriesProjectSkillContent === true,
                excludes: await toolExcludesProjectSkillContent(config),
              }
            );
            return {
              kind: "completed",
              report: {
                taskId: createdTask.taskId,
                reportMarkdown: classified.reportMarkdown,
                ...(classified.carriesProjectSkillContent === true
                  ? { carriesProjectSkillContent: true }
                  : {}),
                structuredOutput: classified.structuredOutput,
                title: classified.title,
                agentId: requestedAgentId,
                agentType: requestedAgentId,
                // Prefer the settings the report was produced with: a plan child that
                // auto-handoffs to exec rewrites its task settings after launch.
                modelString: report.model ?? createdTask.modelString,
                thinkingLevel: report.thinkingLevel ?? createdTask.thinkingLevel,
                desktopOwnerWorkspaceId: createdTask.desktopOwnerWorkspaceId,
              } satisfies CompletedTaskInfo,
            };
          } catch (error: unknown) {
            if (abortSignal?.aborted) {
              return { kind: "interrupted" };
            }
            if (error instanceof ForegroundWaitBackgroundedError) {
              return { kind: "backgrounded" };
            }
            const errorMessage = getErrorMessage(error);
            if (errorMessage === "Timed out waiting for agent_report") {
              return { kind: "timed_out" };
            }
            if (errorMessage === "Task interrupted") {
              return { kind: "task_interrupted" };
            }
            return { kind: "error", error };
          }
        })
      );

      if (waitOutcomes.some((outcome) => outcome.kind === "interrupted")) {
        throw new Error("Interrupted");
      }

      const unexpectedFailure = waitOutcomes.find(
        (outcome): outcome is Extract<ForegroundWaitOutcome, { kind: "error" }> =>
          outcome.kind === "error"
      );
      if (unexpectedFailure) {
        throw unexpectedFailure.error;
      }

      const completedReports = waitOutcomes.flatMap((outcome) =>
        outcome.kind === "completed" ? [outcome.report] : []
      );
      if (completedReports.length === createdTasks.length) {
        return parseToolResult(
          TaskToolResultSchema,
          buildCompletedTaskResult({ reports: completedReports }),
          "task"
        );
      }

      const wasBackgrounded = waitOutcomes.some((outcome) => outcome.kind === "backgrounded");
      const didTimeOut = waitOutcomes.some((outcome) => outcome.kind === "timed_out");
      const hadInterruptedTask = waitOutcomes.some(
        (outcome) => outcome.kind === "task_interrupted"
      );

      // Foreground waits that exceeded their budget but whose tasks keep running become
      // non-blocking: persist notify_on_terminal so the owner is not re-forced to await them.
      await Promise.all(
        waitOutcomes.flatMap((outcome, index) => {
          const task = createdTasks[index];
          return outcome.kind === "timed_out" && task != null
            ? [taskService.markBackgroundWorkNotifyOnTerminal?.(task.taskId, workspaceId)]
            : [];
        })
      );
      if (wasBackgrounded || didTimeOut || hadInterruptedTask) {
        return parseToolResult(
          TaskToolResultSchema,
          buildPendingTaskResult({
            tasks: normalizePendingTaskStatuses({
              taskService,
              createdTasks,
              completedReports,
            }),
            reports: completedReports,
            note: hadInterruptedTask
              ? buildInterruptedTaskNote(createdTasks.length)
              : buildForegroundContinuationNote(
                  createdTasks.length,
                  wasBackgrounded ? "backgrounded" : "timed_out"
                ),
            forceGrouped: taskGroupCount > 1,
          }),
          "task"
        );
      }

      throw new Error("Task foreground wait ended without a terminal result");
    },
  });
  return markBuiltInTaskTool(taskTool);
};
