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
  type TaskToolSpeed,
} from "@/common/utils/tools/toolDefinitions";
import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import {
  RUNTIME_MODE,
  runtimeModeSupportsSharedTaskWorkspace,
  type RuntimeMode,
} from "@/common/types/runtime";
import type { Result } from "@/common/types/result";
import type {
  BridgedBashCall,
  ParallelSlotWait,
  ParallelSlotWaitEvent,
  TaskCreatedEvent,
} from "@/common/types/stream";
import { log } from "@/node/services/log";
import {
  ForegroundWaitBackgroundedError,
  type TaskCreateResult,
} from "@/node/services/taskService";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";

import { formatParallelSlotWait } from "@/common/utils/tools/parallelSlotWait";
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
  WorkspaceTurnWakeHold,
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
  THINKING_LEVELS,
  type ParsedThinkingInput,
  type ThinkingLevel,
} from "@/common/types/thinking";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import type { AvailableModel } from "@/common/types/tools";
import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import { coerceNonEmptyString } from "@/node/services/taskUtils";
import {
  BRIDGED_CALL_MAX_WAIT_MS,
  bridgedCallOf,
  consumeBridgedTurnWake,
  type BridgedCall,
} from "@/node/services/xumToolBridge/bridgedCall";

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
// Bash-only has no run_in_background: the shell's `&` backgrounds a call.
const BASH_ONLY_BACKGROUND_HINT = "[meant to run in the background (&)]";

/**
 * Build dynamic task tool description with runtime-specific workspace visibility
 * guidance and the currently available sub-agents.
 */
function buildTaskDescription(config: ToolConfiguration): string {
  const runtimeMode = resolveRuntimeMode(config);
  const bashOnly = config.bashVariant === "bashOnly";
  const baseDescription = buildTaskToolDescription(runtimeMode, {
    sharedIsolation: supportsSharedIsolation(config),
    bashOnly,
  });
  const subagents = config.availableSubagents?.filter((a) => a.subagentRunnable) ?? [];

  if (subagents.length === 0) {
    return baseDescription;
  }

  const subagentLines = subagents.map((agent) => {
    const desc = agent.description ? `: ${agent.description}` : "";
    // A hint only (Cursor plugin RFC, D12): run_in_background keeps its default.
    const hint =
      agent.backgroundHint === true
        ? ` ${bashOnly ? BASH_ONLY_BACKGROUND_HINT : BACKGROUND_HINT}`
        : "";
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

// `<base>[-<thinking level>][-fast]`; the lazy base leaves both suffixes to the groups.
const EFFORT_SLUG_PATTERN = new RegExp(`^(.+?)(?:-(${THINKING_LEVELS.join("|")}))?(-fast)?$`);

/**
 * The chat speed (ServiceTier) each task `speed` maps to. Standard is "default", the value the
 * chat stores when the user turns Fast off (toggleServiceTier), so it also overrides a Fast
 * default instead of inheriting it. Fast is "priority": the model factory maps it to Anthropic
 * `speed: "fast"` and the xAI and OpenAI priority tiers where the model and route support them.
 */
const TASK_SPEED_SERVICE_TIERS: Record<TaskToolSpeed, ServiceTier> = {
  standard: "default",
  fast: "priority",
};

/**
 * Map a `<model>-<effort>[-fast]` slug (pstack's form, e.g. `claude-opus-5-5-xhigh`,
 * `grok-4.7-xhigh-fast`) to a known model ID plus thinking level. The base must be a
 * Xum alias or a known provider model ID. `-fast` asks for Fast mode, which stays inert
 * on models and routes without it. Returns null when the slug does not map.
 */
function mapEffortSlug(
  raw: string
): { model: string; effort?: ThinkingLevel; fast: boolean } | null {
  const match = EFFORT_SLUG_PATTERN.exec(raw.trim().toLowerCase());
  if (match == null) return null;
  const [, base, effortToken, fastSuffix] = match;
  const effort = THINKING_LEVELS.find((level) => level === effortToken);
  const model =
    normalizeModelInput(base).model ??
    Object.values(KNOWN_MODELS).find((known) => known.providerModelId === base)?.id;
  return model == null ? null : { model, effort, fast: fastSuffix != null };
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
  return {
    modelString: slug.model,
    ...(slug.effort != null ? { thinkingLevel: slug.effort } : {}),
    ...(slug.fast ? { serviceTier: TASK_SPEED_SERVICE_TIERS.fast } : {}),
  };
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
  args: { model?: string | null; thinking?: string | null; speed?: TaskToolSpeed | null },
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
    overrides.serviceTier = TASK_SPEED_SERVICE_TIERS[args.speed];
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
  bashCall: BridgedBashCall | undefined;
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
      ...(params.bashCall != null ? { bashCall: params.bashCall } : {}),
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      timestamp: nodeClock.nowMs(),
    } satisfies TaskCreatedEvent,
    "task"
  );
}

/**
 * Shows a task(kind: "workspace") call that waits for a parallel slot, for as long as it waits.
 * A call the model made gets a parallel-slot-wait event for each place in line, and one without a
 * wait once its creation settles (`settled`); its card shows the wait in between. A bridged call
 * has no card, so its `xum tool` process prints each place instead.
 */
function parallelSlotWaitDisplay(params: {
  config: ToolConfiguration;
  workspaceId: string;
  toolCallId: string | undefined;
  bridged: BridgedCall | undefined;
}): {
  onSlotWait: (wait: ParallelSlotWait) => void;
  settled: <T>(creating: Promise<T>) => Promise<T>;
} {
  const { config, workspaceId, toolCallId, bridged } = params;
  if (bridged != null) {
    return {
      onSlotWait: (wait) => bridged.notice?.(formatParallelSlotWait(wait)),
      settled: (creating) => creating,
    };
  }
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

function serializeCompletedReport(report: CompletedTaskInfo, paged = true) {
  // A foreground result holds the first page of a long report, like task_await does; the
  // note names the task_await call that reads the next page. A bridged call prints it whole.
  const page = paged
    ? pageTaskReportForResult(report.taskId, report.reportMarkdown, undefined)
    : { text: report.reportMarkdown, nextCharOffset: undefined, note: undefined };
  return {
    taskId: report.taskId,
    reportMarkdown: page.text,
    nextCharOffset: page.nextCharOffset,
    note: page.note,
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

function serializeCompletedReports(reports: readonly CompletedTaskInfo[], paged = true) {
  return reports.map((report) => serializeCompletedReport(report, paged));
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
  /** false: each report whole, for a bash-only call that has no task_await to page with. */
  paged?: boolean;
}): z.infer<typeof TaskToolResultSchema> {
  const status = toAggregatePendingStatus(params.tasks.map((task) => task.status));
  const serializedReports =
    params.reports && params.reports.length > 0
      ? serializeCompletedReports(params.reports, params.paged)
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
  paged?: boolean;
}): z.infer<typeof TaskToolResultSchema> {
  const serializedReports = serializeCompletedReports(params.reports, params.paged);
  if (serializedReports.length === 1) {
    const report = serializedReports[0];
    return {
      status: "completed",
      taskId: report.taskId,
      reportMarkdown: report.reportMarkdown,
      nextCharOffset: report.nextCharOffset,
      note: report.note,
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

/** Stops the tasks a bridged call started; each stop is best-effort (a reported task has none). */
async function stopBridgedTasks(
  taskService: ReturnType<typeof requireTaskService>,
  workspaceId: string,
  taskIds: readonly string[]
): Promise<void> {
  await Promise.all(
    taskIds.map(async (taskId) => {
      const stopped = await taskService
        .stopDescendantAgentTask(workspaceId, taskId)
        .catch((error: unknown) => ({ success: false as const, error: getErrorMessage(error) }));
      if (!stopped.success) {
        log.debug("[task tool] bridged task stop skipped", { taskId, error: stopped.error });
      }
    })
  );
}

/**
 * Background launches are non-blocking with terminal wake-up; foreground/default block. A bridged
 * call waits in its CLI process instead, which a parent's stream end must not hold.
 */
function taskAttentionPolicy(
  runInBackground: boolean | null | undefined,
  bridged: BridgedCall | undefined
): "notify_on_terminal" | "blocking_until_terminal" {
  return runInBackground === true || bridged != null
    ? "notify_on_terminal"
    : "blocking_until_terminal";
}

const BRIDGED_CALL_ENDED =
  "Interrupted: the xum tool process ended, so the tasks it started were stopped";

/**
 * UI-only signal: exposes the spawned task IDs once every create of the call settled. A bridged
 * call names its bash call, the transcript row the timeline entry links to.
 */
function announceCreatedTasks(
  config: ToolConfiguration,
  workspaceId: string,
  toolCallId: string,
  tasks: readonly SpawnedTaskInfo[],
  bashCall?: BridgedBashCall
): void {
  for (const task of tasks) {
    emitTaskCreatedEvent({ config, workspaceId, toolCallId, taskId: task.taskId, bashCall });
  }
}

/**
 * Records a bridged call's children, so the side log and its live event name each child as soon
 * as its row exists (TaskCreateArgs.onPersisted), and at the latest once its create succeeds. A
 * stop or crash before its create returns then still finds the child the call held. The writes
 * run one at a time, each naming the children made by then in launch order.
 */
class BridgedChildRecord {
  private readonly taskIds: Array<string | undefined>;
  private writes = Promise.resolve();

  constructor(
    readonly bridged: BridgedCall,
    launches: number
  ) {
    this.taskIds = Array.from({ length: launches }, () => undefined);
  }

  /** The record of a bridged call's creates; none for a call outside the bridge. */
  static of(bridged: BridgedCall | undefined, launches: number): BridgedChildRecord | undefined {
    return bridged != null ? new BridgedChildRecord(bridged, launches) : undefined;
  }

  /** The create field that records the child at `index` once its row exists. */
  static persistedField(
    record: BridgedChildRecord | undefined,
    index: number
  ): { onPersisted?: (taskId: string) => Promise<void> } {
    if (record == null) return {};
    return {
      onPersisted: (taskId) => {
        record.add(index, taskId);
        return record.writes;
      },
    };
  }

  /** Each create, settled once its child is queued for the record. */
  recordEach(
    creates: ReadonlyArray<Promise<Result<TaskCreateResult, string>>>
  ): Array<Promise<Result<TaskCreateResult, string>>> {
    return creates.map(async (create, index) => {
      const created = await create;
      if (created.success) this.add(index, created.data.taskId);
      return created;
    });
  }

  /** Every write queued so far; rejects when one failed. */
  written(): Promise<void> {
    return this.writes;
  }

  private add(index: number, taskId: string): void {
    if (this.taskIds[index] === taskId) return;
    this.taskIds[index] = taskId;
    const made = this.taskIds.filter((id) => id !== undefined);
    this.writes = this.writes.then(() => this.bridged.started({ kind: "tasks", taskIds: made }));
    // Read once every create settled; until then a failed write must not go unobserved.
    this.writes.catch(() => undefined);
  }
}

/** A child's report as a bridged call prints it, waited for with no backgrounding. */
async function waitForChildReport(
  taskService: ReturnType<typeof requireTaskService>,
  workspaceId: string,
  task: SpawnedTaskInfo,
  agentId: string
): Promise<CompletedTaskInfo> {
  const report = await taskService.waitForAgentReport(task.taskId, {
    requestingWorkspaceId: workspaceId,
    backgroundOnMessageQueued: false,
    timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
  });
  return {
    taskId: task.taskId,
    reportMarkdown: report.reportMarkdown,
    structuredOutput: report.structuredOutput,
    title: report.title,
    agentId,
    agentType: agentId,
    modelString: report.model ?? task.modelString,
    thinkingLevel: report.thinkingLevel ?? task.thinkingLevel,
    desktopOwnerWorkspaceId: task.desktopOwnerWorkspaceId,
  };
}

/**
 * A bridged task call (`xum tool task`): waits for every report with no backgrounding, and stops
 * the tasks when the CLI process ends first, a create failed or a task failed. Each child's
 * report waiter starts as soon as its create settles: a fast child can report while another
 * create still runs, and only a waiting waiter keeps that report out of the parent's chat. When
 * the CLI ends during creation, the creates still running are awaited too: a CLI's end stops no
 * parent turn, so no Stop cascade follows, and every child they made is stopped here. The waits
 * get no abort signal: each waiter stays registered until the stop settles it, so a report that
 * lands meanwhile is consumed here rather than waking the parent.
 */
async function waitForBridgedAgentReports(params: {
  /** The bridged call, and its record of the children of `creates` (BridgedChildRecord.persistedField). */
  record: BridgedChildRecord;
  config: ToolConfiguration;
  taskService: ReturnType<typeof requireTaskService>;
  workspaceId: string;
  toolCallId: string;
  creates: ReadonlyArray<Promise<Result<TaskCreateResult, string>>>;
  agentId: string;
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { taskService, workspaceId } = params;
  const recorded = params.record.recordEach(params.creates);
  const reports = Promise.all(
    recorded.map(async (create) => {
      const created = await create;
      if (!created.success) return undefined;
      const task = spawnedTaskOf(created.data);
      const report = await waitForChildReport(taskService, workspaceId, task, params.agentId);
      // The call prints this report with the others: a message to the child now gets an answer
      // no call prints, so the child is no longer held.
      params.record.bridged.answered(task.taskId);
      return report;
    })
  );
  // A failed create or a stop rejects it before the reports are read.
  reports.catch(() => undefined);
  const creating = Promise.allSettled(recorded);
  const created = await raceWithAbortAndTimeout(creating, { signal: params.abortSignal });
  const settled = created.kind === "ok" ? created.value : await creating;
  const { createdTasks, failures } = collectTaskGroupCreates(settled);
  if (created.kind !== "ok") failures.unshift(new Error(BRIDGED_CALL_ENDED));
  announceCreatedTasks(
    params.config,
    workspaceId,
    params.toolCallId,
    createdTasks,
    params.record.bridged.bashCall
  );
  const taskIds = createdTasks.map((task) => task.taskId);
  await params.record.written();
  if (failures.length > 0) {
    await stopBridgedTasks(taskService, workspaceId, taskIds);
    throw failures[0];
  }
  const outcome = await raceWithAbortAndTimeout(reports, { signal: params.abortSignal }).catch(
    async (error: unknown) => {
      await stopBridgedTasks(taskService, workspaceId, taskIds);
      throw error;
    }
  );
  if (outcome.kind !== "ok") {
    await stopBridgedTasks(taskService, workspaceId, taskIds);
    throw new Error(BRIDGED_CALL_ENDED);
  }
  // Every create succeeded, so every child has its report.
  const completed = outcome.value.filter((report) => report !== undefined);
  return parseToolResult(
    TaskToolResultSchema,
    buildCompletedTaskResult({ reports: completed, paged: false }),
    "task"
  );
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
  outcomes: readonly ForegroundWaitOutcome[],
  paged: boolean
): unknown {
  const reports = outcomes.flatMap((outcome) =>
    outcome.kind === "completed" ? [outcome.report] : []
  );
  if (reports.length === tasks.length) {
    return parseToolResult(
      TaskToolResultSchema,
      buildCompletedTaskResult({ reports, paged }),
      "task"
    );
  }
  const settled = tasks.map((task, index) => ({
    ...task,
    status:
      outcomes[index].kind === "completed" ? ("completed" as const) : ("interrupted" as const),
  }));
  // An unpaged result goes to a bash-only call, which has no task_await: its group is final here.
  const note = paged
    ? buildInterruptedTaskNote(tasks.length)
    : "Some candidates were interrupted before reporting; these are the group's final results.";
  return buildGroupedPendingResult(settled, note, reports, paged);
}

/**
 * A bridged best-of call (`xum tool task --kind workspace --n`): waits for every candidate with no
 * backgrounding, as waitForBridgedAgentReports does for sub-agents. A failed candidate or the CLI
 * process ending interrupts the others. Either way every candidate's wake is recorded as
 * delivered: the CLI printed the group, or the call failed.
 */
async function waitForBridgedWorkspaceTurnGroup(params: {
  bridged: BridgedCall;
  manager: WorkspaceTurnManagerOf;
  workspaceId: string;
  created: readonly CreatedWorkspaceTurn[];
  failures: readonly unknown[];
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { manager, workspaceId, created } = params;
  if (created.length > 0) {
    await params.bridged.started({ kind: "tasks", taskIds: created.map((turn) => turn.taskId) });
  }
  const waits = created.map((turn) =>
    manager.waitForWorkspaceTurn(turn.taskId, {
      requestingWorkspaceId: workspaceId,
      backgroundOnMessageQueued: false,
      timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
    })
  );
  for (const wait of waits) wait.catch(() => undefined);
  const consumeWakes = () =>
    Promise.all(
      created.map((turn, index) =>
        consumeBridgedTurnWake(
          manager,
          {
            ownerWorkspaceId: workspaceId,
            consumingWorkspaceId: workspaceId,
            handleId: turn.taskId,
            returnedWholeGroup: true,
          },
          waits[index]
        )
      )
    );
  const interruptAll = async () => {
    await Promise.all(
      created.map(async (turn) => {
        const interrupted = await manager.interruptWorkspaceTurn(workspaceId, turn.taskId);
        if (!interrupted.success) {
          log.debug("[task tool] bridged workspace turn interrupt skipped", {
            taskId: turn.taskId,
            error: interrupted.error,
          });
        }
      })
    );
    await consumeWakes();
  };
  if (params.failures.length > 0) {
    await interruptAll();
    throw params.failures[0];
  }
  // A candidate that settled without an answer (an archive interrupted it, or it failed) leaves
  // the others running: the group returns once every candidate settled, naming it interrupted, as
  // the foreground group does. Only a wait that fails on a running candidate ends the call.
  const outcomes = created.map((turn, index) =>
    waits[index].then(
      (report): ForegroundWaitOutcome => ({
        kind: "completed",
        report: workspaceTurnReportOf(turn, report),
      }),
      async (error: unknown): Promise<ForegroundWaitOutcome> => {
        if (await settledWithoutAnswer(manager, workspaceId, turn.taskId)) {
          return { kind: "task_interrupted" };
        }
        throw error;
      }
    )
  );
  const outcome = await raceWithAbortAndTimeout(Promise.all(outcomes), {
    signal: params.abortSignal,
  }).catch(async (error: unknown) => {
    await interruptAll();
    throw error;
  });
  if (outcome.kind !== "ok") {
    await interruptAll();
    throw new Error(BRIDGED_CALL_ENDED);
  }
  await consumeWakes();
  return buildSettledWorkspaceTurnGroupResult(
    created.map(workspaceTurnTaskOf),
    outcome.value,
    false
  );
}

interface WorkspaceTurnGroupParams {
  manager: WorkspaceTurnManagerOf;
  taskService: ReturnType<typeof requireTaskService>;
  workspaceId: string;
  groupId: string;
  launches: readonly TaskGroupLaunchDescriptor[];
  createArgs: (prompt: string, bestOf: WorkspaceTurnGroupSlot) => WorkspaceTurnCreateArgs;
  bridged: BridgedCall | undefined;
  runInBackground: boolean;
  abortSignal: AbortSignal | undefined;
  /** The call's card (or `xum tool` lines) while a candidate waits for a parallel slot. */
  slotWait: ReturnType<typeof parallelSlotWaitDisplay>;
}

/**
 * task(kind: "workspace", n > 1): n new workspaces, one candidate turn each, as one best-of group.
 * The group reaches its creator once, after the last candidate settled: here when this call waits,
 * else through task_await and the wake, which hold every candidate until the group settled
 * (WorkspaceTurnManager.getWorkspaceTurnGroup).
 */
async function runWorkspaceTurnGroup(params: WorkspaceTurnGroupParams): Promise<unknown> {
  // A bash-only call prints the group itself, so it holds every candidate's wake from the moment
  // each handle exists until it recorded them delivered (holdWorkspaceTurnWakes).
  using wakeHold =
    params.bridged != null ? params.manager.holdWorkspaceTurnWakes(params.workspaceId) : undefined;
  const { created, failures } = await createWorkspaceTurnCandidates(params, wakeHold);
  if (params.bridged != null) {
    return await waitForBridgedWorkspaceTurnGroup({
      bridged: params.bridged,
      manager: params.manager,
      workspaceId: params.workspaceId,
      created,
      failures,
      abortSignal: params.abortSignal,
    });
  }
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
  reports?: CompletedTaskInfo[],
  paged = true
): unknown {
  return parseToolResult(
    TaskToolResultSchema,
    buildPendingTaskResult({ tasks, reports, note, forceGrouped: true, paged }),
    "task"
  );
}

/** Creates every candidate at once; a failed one leaves the others running. */
async function createWorkspaceTurnCandidates(
  params: WorkspaceTurnGroupParams,
  wakeHold: WorkspaceTurnWakeHold | undefined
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
            wakeHold,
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
    return buildSettledWorkspaceTurnGroupResult(tasks, outcomes, true);
  }
  return await continueWorkspaceTurnGroupInBackground(params, created, tasks, outcomes);
}

/**
 * Some candidate still runs: no report goes out before the group settled. A candidate whose wait
 * ran out stops blocking this creator's turn and wakes it when the group settles instead.
 */
async function continueWorkspaceTurnGroupInBackground(
  params: WorkspaceTurnGroupParams,
  created: readonly CreatedWorkspaceTurn[],
  tasks: SpawnedTaskInfo[],
  outcomes: readonly ForegroundWaitOutcome[]
): Promise<unknown> {
  await Promise.all(
    outcomes.flatMap((outcome, index) =>
      outcome.kind === "timed_out"
        ? [
            params.taskService.markBackgroundWorkNotifyOnTerminal?.(
              created[index].taskId,
              params.workspaceId
            ),
          ]
        : []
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

/**
 * A bridged `task` with kind "workspace": waits for the turn, and interrupts it on an abort.
 * Either way the turn's wake is then recorded as delivered.
 */
async function waitForBridgedWorkspaceTurn(params: {
  bridged: BridgedCall;
  workspaceTurnManager: ReturnType<typeof requireWorkspaceTurnManager>;
  workspaceId: string;
  taskId: string;
  fallbackWorkspaceId: string | undefined;
  abortSignal: AbortSignal | undefined;
}): Promise<unknown> {
  const { workspaceTurnManager, workspaceId, taskId } = params;
  await params.bridged.started({ kind: "tasks", taskIds: [taskId] });
  const wait = workspaceTurnManager.waitForWorkspaceTurn(taskId, {
    requestingWorkspaceId: workspaceId,
    backgroundOnMessageQueued: false,
    timeoutMs: BRIDGED_CALL_MAX_WAIT_MS,
  });
  const interrupt = async () => {
    const interrupted = await workspaceTurnManager.interruptWorkspaceTurn(workspaceId, taskId);
    if (!interrupted.success) {
      log.debug("[task tool] bridged workspace turn interrupt skipped", {
        taskId,
        error: interrupted.error,
      });
    }
  };
  const consumeWake = () =>
    consumeBridgedTurnWake(
      workspaceTurnManager,
      { ownerWorkspaceId: workspaceId, consumingWorkspaceId: workspaceId, handleId: taskId },
      wait
    );
  const outcome = await raceWithAbortAndTimeout(wait, { signal: params.abortSignal }).catch(
    async (error: unknown) => {
      await interrupt();
      await consumeWake();
      throw error;
    }
  );
  if (outcome.kind !== "ok") {
    await interrupt();
    await consumeWake();
    throw new Error(BRIDGED_CALL_ENDED);
  }
  await consumeWake();
  const report = outcome.value;
  return parseToolResult(
    TaskToolResultSchema,
    {
      status: "completed" as const,
      taskId,
      workspaceId: report.workspaceId ?? params.fallbackWorkspaceId,
      handleKind: "workspace_turn" as const,
      title: report.title,
      messageId: report.messageId,
      finalMessageRef: report.finalMessageRef,
      reportMarkdown: report.reportMarkdown,
    },
    "task"
  );
}

/** A bash-only turn's spawn: taskService refuses an agent the child cannot run (design 12). */
function bashOnlySpawnField(config: ToolConfiguration): { spawnedFromBashOnly?: true } {
  return config.bashVariant === "bashOnly" ? { spawnedFromBashOnly: true } : {};
}

export const createTaskTool: ToolFactory = (config: ToolConfiguration) => {
  // Only advertise the `isolation` parameter where sharing the parent checkout is supported (see
  // supportsSharedIsolation). Elsewhere the field is omitted from the schema entirely, so it never
  // enters LLM context.
  const inputSchema = buildTaskToolAgentArgsSchema({
    includeIsolation: supportsSharedIsolation(config),
    bashOnly: config.bashVariant === "bashOnly",
  });
  const taskTool = tool({
    description: buildTaskDescription(config),
    inputSchema,
    execute: async (args, options): Promise<unknown> => {
      const { abortSignal, toolCallId } = options;
      // `xum tool task` (bash-only): blocks until the reports, and the CLI process owns its life.
      const bridged = bridgedCallOf(options);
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
      const attentionPolicy = taskAttentionPolicy(run_in_background, bridged);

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
            manager: workspaceTurnManager,
            taskService,
            workspaceId,
            groupId: buildTaskGroupId(workspaceId, toolCallId),
            launches: workspaceLaunches,
            createArgs: workspaceTurnArgs,
            bridged,
            runInBackground: run_in_background === true,
            abortSignal,
            slotWait: parallelSlotWaitDisplay({ config, workspaceId, toolCallId, bridged }),
          });
        }
        // The call holds its turn's wake while it runs: no wake may announce a handle before this
        // call returned it, and a bash-only call prints the result itself.
        using wakeHold = workspaceTurnManager.holdWorkspaceTurnWakes(workspaceId);
        const slotWait = parallelSlotWaitDisplay({ config, workspaceId, toolCallId, bridged });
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
        if (bridged != null) {
          return await waitForBridgedWorkspaceTurn({
            bridged,
            workspaceTurnManager,
            workspaceId,
            taskId: created.data.taskId,
            fallbackWorkspaceId: created.data.workspaceId,
            abortSignal,
          });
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
          return parseToolResult(
            TaskToolResultSchema,
            {
              status: "completed" as const,
              taskId: created.data.taskId,
              workspaceId: report.workspaceId ?? created.data.workspaceId,
              handleKind: "workspace_turn" as const,
              title: report.title,
              messageId: report.messageId,
              finalMessageRef: report.finalMessageRef,
              ...pageWorkspaceTurnReport(
                created.data.taskId,
                report.reportMarkdown,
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
      const record = BridgedChildRecord.of(bridged, taskGroupLaunches.length);
      const creates = taskGroupLaunches.map(async (launch, index) =>
        taskService.create({
          parentWorkspaceId: workspaceId,
          kind: "agent",
          agentId: requestedAgentId,
          // Legacy alias (persisted for older clients / on-disk compatibility).
          agentType: requestedAgentId,
          prompt: launch.prompt,
          title,
          ...(aiOverrides.modelString != null ? { modelString: aiOverrides.modelString } : {}),
          ...(aiOverrides.thinkingLevel != null
            ? { thinkingLevel: aiOverrides.thinkingLevel }
            : {}),
          serviceTier: aiOverrides.serviceTier,
          ...(isolation != null ? { isolation } : {}),
          ...(desktop != null ? { desktop } : {}),
          ...(parentRuntimeAiSettings != null ? { parentRuntimeAiSettings } : {}),
          ...bashOnlySpawnField(config),
          attentionPolicy,
          abortSignal,
          ...BridgedChildRecord.persistedField(record, index),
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

      if (record != null) {
        return await waitForBridgedAgentReports({
          record,
          config,
          taskService,
          workspaceId,
          toolCallId,
          creates,
          agentId: requestedAgentId,
          abortSignal,
        });
      }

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

            return {
              kind: "completed",
              report: {
                taskId: createdTask.taskId,
                reportMarkdown: report.reportMarkdown,
                structuredOutput: report.structuredOutput,
                title: report.title,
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
