import assert from "@/common/utils/assert";
import { knownFinalMessageRefFields } from "@/common/types/workspaceTurn";
import { capStructuredResultForModel } from "@/common/utils/workflowRunMessages";
import { clockOf, nodeClock, type HostClock } from "@/node/utils/hostClock";
import { tool } from "ai";
import type { z } from "zod";
import { bridgedCallOf } from "@/node/services/xumToolBridge/bridgedCall";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { readSubagentGitPatchArtifact } from "@/node/services/subagentGitPatchArtifacts";
import { toolExcludesProjectSkillContent } from "@/node/services/tools/projectSkillContentGate";
import {
  applyTaskReportProvenance,
  taskReportWithheld,
  workspaceHistoryCarriesProjectSkillContent,
} from "@/node/services/tools/taskReportProvenance";
import { WorkflowRunRecordSchema } from "@/common/orpc/schemas";
import {
  COMPLETED_REPORT_REFETCH_NOTE,
  JobAwaitToolArgsSchema,
  TaskAwaitToolResultSchema,
  TOOL_DEFINITIONS,
  workspaceTurnSharedTargetNote,
} from "@/common/utils/tools/toolDefinitions";
import { formatLateSubagentReportNote } from "@/common/utils/subagentReportEnvelope";
import { describeFailedWorkflowRunRecovery } from "@/common/utils/workflowRetryEligibility";
import {
  isActiveWorkflowRunStatus,
  isNestedWorkflowRun,
  isTerminalWorkflowRunStatus,
  type WorkflowRunRecord,
} from "@/common/types/workflow";

import { fromBashTaskId, isWorkflowRunTaskId, toBashTaskId } from "./taskId";
import { pageTaskReportForResult } from "@/common/utils/tools/pageToolText";
import { formatBashOutputReport } from "./bashTaskReport";
import { waitsForUserAnswer } from "@/node/services/pendingUserAnswer";
import {
  canReadBackgroundJob,
  dedupeStrings,
  parseToolResult,
  requireTaskService,
  requireWorkspaceTurnManager,
  requireWorkspaceId,
} from "./toolUtils";
import { getErrorMessage } from "@/common/utils/errors";
import {
  isActiveWorkspaceTurnTaskStatus,
  isWorkspaceTurnTaskId,
  type WorkspaceTurnTaskHandleRecord,
  type WorkspaceTurnTaskStatus,
} from "@/node/services/taskHandleStore";
import { buildWorkflowProgressSummary, formatWorkflowProgressNote } from "./workflowProgress";
import type { AgentTaskStatus } from "@/node/services/taskWorkspaceSeam";
import type { TaskService } from "@/node/services/taskService";
import {
  ForegroundWaitBackgroundedError,
  type AgentTaskStatusLookup,
  type AgentTaskTimestamps,
} from "@/node/services/taskService";
import type {
  WorkspaceTurnGroup,
  WorkspaceTurnManager,
  WorkspaceTurnSnapshot,
} from "@/node/services/workspaceTurnManager";

const DEFAULT_TASK_AWAIT_TIMEOUT_MS = 600_000;
const WORKFLOW_AWAIT_POLL_INTERVAL_MS = 250;
// Shared fallback used when a workspace-turn record errored without a specific message,
// so every error-status await result path reports identical text.
const WORKSPACE_TURN_DEFAULT_ERROR = "Workspace turn failed";
// Root's wording: a target on the caller's checkout commits straight into it.
const SHARED_CHECKOUT_TURN_NOTE =
  "Commits made in this turn are already in your checkout; there is no patch to apply.";

// Status values for which task_await still treats an agent task as live and
// should surface the live status (plus an `elapsed_ms` field) instead of
// awaiting a report. Centralised here so the timeout=0 and "timed out" error
// branches below stay in lockstep when shared fields are added — see #3234,
// which extended both branches symmetrically with `getAgentTaskElapsedField`.
type AgentTaskActiveStatus = "queued" | "starting" | "running" | "awaiting_report";

function isAgentTaskActiveStatus(status: AgentTaskStatus | null): status is AgentTaskActiveStatus {
  return (
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "awaiting_report"
  );
}

function coerceTimeoutMs(timeoutSecs: unknown): number | undefined {
  if (typeof timeoutSecs !== "number" || !Number.isFinite(timeoutSecs)) return undefined;
  if (timeoutSecs < 0) return undefined;
  const timeoutMs = Math.floor(timeoutSecs * 1000);
  return timeoutMs;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (value == null) {
    return undefined;
  }

  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

// Wall clock on purpose: TaskService stamps createdAt/reportedAt with Date.now() (#7282).
function getAgentTaskElapsedMs(
  timestamps: AgentTaskTimestamps | null | undefined
): number | undefined {
  const createdAtMs = parseTimestampMs(timestamps?.createdAt);
  if (createdAtMs == null) {
    return undefined;
  }

  const endAtMs = parseTimestampMs(timestamps?.reportedAt) ?? nodeClock.nowMs();
  return Math.max(0, endAtMs - createdAtMs);
}

function withElapsedMs(elapsedMs: number | undefined): { elapsed_ms?: number } {
  return elapsedMs == null ? {} : { elapsed_ms: elapsedMs };
}

/**
 * A completed workspace turn's note. A late sub-agent report (one its own background monitor or
 * the user's answer to its question started after its final report) names that report's time and
 * says so before the refetch hint.
 */
function completedWorkspaceTurnNoteFields(
  lateAfter: string | undefined
): { note: string } | { lateAfter: string; note: string } {
  if (lateAfter == null) return { note: COMPLETED_REPORT_REFETCH_NOTE };
  return {
    lateAfter,
    note: `${formatLateSubagentReportNote(lateAfter)} ${COMPLETED_REPORT_REFETCH_NOTE}`,
  };
}

/**
 * What a completed workspace turn hands back besides its report. Its patch, as a sub-agent's, is
 * in the caller's store, keyed by the turn's target workspace, so it is the turn's own only when
 * the target had no other turn (workspaceTurnTargetHadOneTurn); else the note names the target,
 * whose ID applies that patch. The entry can carry no turn ID: an older build would refuse it. A
 * target on the caller's checkout has none: its commits are already there, and the note says so.
 */
async function workspaceTurnHandBack(
  workspaceTurnManager: Pick<
    WorkspaceTurnManager,
    "workspaceTurnTargetSharesOwnerCheckout" | "workspaceTurnTargetHadOneTurn"
  >,
  workspaceSessionDir: string | undefined,
  turn: { targetWorkspaceId: string; ownerWorkspaceId: string; lateAfter: string | undefined }
) {
  const noteFields = completedWorkspaceTurnNoteFields(turn.lateAfter);
  const withNote = (note: string) => ({ ...noteFields, note: `${noteFields.note} ${note}` });
  const { targetWorkspaceId, ownerWorkspaceId } = turn;
  if (
    workspaceTurnManager.workspaceTurnTargetSharesOwnerCheckout(targetWorkspaceId, ownerWorkspaceId)
  ) {
    return withNote(SHARED_CHECKOUT_TURN_NOTE);
  }
  if (
    !(await workspaceTurnManager.workspaceTurnTargetHadOneTurn(targetWorkspaceId, ownerWorkspaceId))
  ) {
    return withNote(workspaceTurnSharedTargetNote(targetWorkspaceId));
  }
  const gitFormatPatch = await readCallerPatch(workspaceSessionDir, targetWorkspaceId);
  return { ...(gitFormatPatch ? { artifacts: { gitFormatPatch } } : {}), ...noteFields };
}

/**
 * What a sub-agent continued through a turn hands back besides its report: its own result shape,
 * with the patch its report branch returns (the caller's store entry keyed by the child, which
 * the turn's settlement refreshes), on its own checkout or not.
 */
async function continuedAgentHandBack(
  workspaceSessionDir: string | undefined,
  childTaskId: string,
  lateAfter: string | undefined
) {
  const gitFormatPatch = await readCallerPatch(workspaceSessionDir, childTaskId);
  return {
    ...(gitFormatPatch ? { artifacts: { gitFormatPatch } } : {}),
    ...completedWorkspaceTurnNoteFields(lateAfter),
  };
}

/** The patch the caller's store keeps under `key`, or null (none, or no session dir to read). */
async function readCallerPatch(workspaceSessionDir: string | undefined, key: string) {
  if (!workspaceSessionDir) return null;
  return await readSubagentGitPatchArtifact(workspaceSessionDir, key);
}

function buildTaskAwaitSequencingError(taskId: string, suggestedTaskIds: string[]) {
  return {
    status: "error" as const,
    taskId,
    error:
      "Do not call task_await in the same parallel tool-call batch as task or bash. " +
      "Wait for the spawning tool result first, then call task_await in a later step. " +
      `Use one of these returned task IDs instead: ${suggestedTaskIds.join(", ")}.`,
  };
}

/**
 * Page a completed report (sub-agent, workspace turn or workflow) to TOOL_TEXT_PAGE_MAX_CHARS.
 * The report stays persisted, so task_await with timeout_secs 0 and offset_chars re-fetches the
 * next page. Bash reports are not paged: their output is already capped per read, and an offset
 * would skip output of an incremental read that no later read returns.
 */
function pageCompletedReport<T extends { status: string; taskId: string }>(
  result: T,
  offsetChars: number | null | undefined,
  jobsOnly: boolean
): T {
  if (!isPageableReport(result)) return result;
  const { text, ...paging } = pageTaskReportForResult(
    result.taskId,
    result.reportMarkdown,
    offsetChars,
    jobsOnly
  );
  const firstPage = (offsetChars ?? 0) === 0;
  // A whole report read from the start keeps its result as is (including the re-fetch note).
  if (firstPage && text === result.reportMarkdown) return withCappedStructuredOutput(result);
  const page = { ...result, reportMarkdown: text, ...paging };
  // Only a read from offset 0 carries structuredOutput, so reading a report page by page does
  // not repeat it. Decided by the requested offset, not by the text: an empty report reads back
  // the same empty text at any offset.
  if (!firstPage) Reflect.deleteProperty(page, "structuredOutput");
  return withCappedStructuredOutput(page);
}

/** The result with its structuredOutput capped as any structured value a model reads. */
function withCappedStructuredOutput<T>(result: T): T {
  const structuredOutput = (result as { structuredOutput?: unknown }).structuredOutput;
  if (structuredOutput === undefined) return result;
  const capped = capStructuredResultForModel("structuredOutput", structuredOutput);
  return capped === structuredOutput ? result : { ...result, structuredOutput: capped };
}

const WAITING_FOR_USER_NOTE =
  "It waits for the user's answer to a question or an approval in its own workspace, and goes on once they answer.";

/**
 * An active agent or workspace-turn result whose workspace waits for its user's answer gets a
 * note saying so: the wait is not a stall. A bash process or workflow run ID names no workspace.
 */
function withUserWaitNote<T extends { status: string; taskId: string }>(result: T): T {
  if (result.status !== "running" && result.status !== "awaiting_report") return result;
  if (!waitsForUserAnswer(resultWorkspaceId(result))) return result;
  const note = "note" in result && typeof result.note === "string" ? result.note : undefined;
  return {
    ...result,
    note: note == null ? WAITING_FOR_USER_NOTE : `${note} ${WAITING_FOR_USER_NOTE}`,
  };
}

/** The workspace an await result runs in: a workspace turn names it, an agent task is it. */
function resultWorkspaceId(result: { taskId: string }): string {
  return "workspaceId" in result && typeof result.workspaceId === "string"
    ? result.workspaceId
    : result.taskId;
}

/** A completed, non-bash result with a string report: the results report paging applies to. */
function isPageableReport<T extends { status: string; taskId: string }>(
  result: T
): result is T & { reportMarkdown: string } {
  if (result.status !== "completed" || fromBashTaskId(result.taskId) != null) return false;
  return "reportMarkdown" in result && typeof result.reportMarkdown === "string";
}

// Wall clock on purpose: WorkflowService stamps createdAt/updatedAt with Date.now() (#7282).
function getWorkflowRunElapsedMs(run: WorkflowRunRecord): number | undefined {
  const createdAtMs = parseTimestampMs(run.createdAt);
  if (createdAtMs == null) {
    return undefined;
  }
  const updatedAtMs = parseTimestampMs(run.updatedAt);
  const endAtMs = isTerminalWorkflowRunStatus(run.status) ? updatedAtMs : nodeClock.nowMs();
  return Math.max(0, (endAtMs ?? nodeClock.nowMs()) - createdAtMs);
}

function getWorkflowRunReport(run: WorkflowRunRecord): {
  reportMarkdown: string;
  structuredOutput?: unknown;
} {
  const result = run.events.findLast((event) => event.type === "result")?.result;
  if (result != null) {
    return result;
  }
  return { reportMarkdown: `Workflow ${run.workflow.name} completed without a final report.` };
}

function getWorkflowRunError(run: WorkflowRunRecord): string {
  const message =
    run.events.findLast((event) => event.type === "error")?.message ??
    `Workflow ${run.workflow.name} failed.`;
  // Surface the recovery affordance exactly where the agent sees the failure.
  return `${message} ${describeFailedWorkflowRunRecovery(run)}`;
}

// Failure is the one case where workflow state helps the model decide between
// workflow_resume (retry_from_checkpoint) and a fresh workflow_run. Per-step outcomes are
// enough: completed steps keep their taskId so their durable reports stay re-fetchable via
// task_await without re-running anything.
function buildWorkflowFailureState(run: WorkflowRunRecord) {
  return {
    name: run.workflow.name,
    steps: run.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status,
      ...(step.taskId != null ? { taskId: step.taskId } : {}),
      ...(step.error != null ? { error: step.error } : {}),
    })),
  };
}

function buildWorkflowAwaitResult(run: WorkflowRunRecord, jobsOnly: boolean) {
  // Deliberately omit the full run record (script source, event log, step snapshots):
  // it is huge and model-facing only. In-progress events may never materialize in the final
  // result, so the model only needs the status plus the final report/error.
  const base = {
    taskId: run.id,
    ...withElapsedMs(getWorkflowRunElapsedMs(run)),
  };
  const workflowProgress = buildWorkflowProgressSummary(run);
  const workflowProgressField = workflowProgress == null ? {} : { workflowProgress };

  switch (run.status) {
    case "completed": {
      const result = getWorkflowRunReport(run);
      return {
        status: "completed" as const,
        ...base,
        reportMarkdown: result.reportMarkdown,
        ...(result.structuredOutput !== undefined
          ? { structuredOutput: result.structuredOutput }
          : {}),
        title: run.workflow.name,
        note: jobsOnly ? undefined : COMPLETED_REPORT_REFETCH_NOTE,
      };
    }
    case "failed":
      return {
        status: "error" as const,
        ...base,
        error: getWorkflowRunError(run),
        workflow: buildWorkflowFailureState(run),
      };
    case "interrupted":
      return {
        status: "interrupted" as const,
        ...base,
        note: `Workflow ${run.workflow.name} was interrupted. Durable state is preserved; resume it with workflow_resume.`,
      };
    case "pending":
      return {
        status: "queued" as const,
        ...base,
        ...workflowProgressField,
        note: formatWorkflowProgressNote(`Workflow ${run.workflow.name} is queued.`, run),
      };
    case "backgrounded":
      return {
        status: "backgrounded" as const,
        ...base,
        ...workflowProgressField,
        note: formatWorkflowProgressNote(
          `Workflow ${run.workflow.name} is backgrounded. Use ${jobsOnly ? "xum tool job_await" : "task_await"} to monitor progress.`,
          run
        ),
      };
    case "running":
      return {
        status: "running" as const,
        ...base,
        ...workflowProgressField,
        note: formatWorkflowProgressNote(`Workflow ${run.workflow.name} is still running.`, run),
      };
  }
}

async function waitForDelayOrAbort(
  clock: HostClock,
  delayMs: number,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const cancelTimer = clock.setTimer(resolve, delayMs);
    signal.addEventListener(
      "abort",
      () => {
        cancelTimer();
        resolve();
      },
      { once: true }
    );
  });
}

/** A candidate's own result is final once its turn settled; the group's waits for all of them. */
function isSettledCandidateResult(result: { status: string } | undefined): boolean {
  return (
    result?.status === "completed" || result?.status === "interrupted" || result?.status === "error"
  );
}

/**
 * The best-of groups of workspace turns among the awaited IDs (WorkspaceTurnGroup). Awaiting one
 * candidate awaits its whole group, and a group is one unit toward min_completed, done once every
 * candidate settled. Until then each settled candidate's result is held, so the group's results
 * reach the creator together, once.
 */
class AwaitedWorkspaceTurnGroups {
  /** Groups found not whole at refresh: still creating, or with a member not awaited. */
  private readonly incompleteGroupIds = new Set<string>();
  /** Candidates whose results this call held back (heldResult). */
  private readonly heldTaskIds = new Set<string>();
  /** Whether the user interrupted this call: what it returns then reaches nobody. */
  private interrupted = false;

  private constructor(
    /** The awaited IDs; a group's members keep candidate order, at the first one asked for. */
    readonly taskIds: readonly string[],
    private readonly groupByTaskId: ReadonlyMap<string, WorkspaceTurnGroup>
  ) {}

  static async resolve(
    manager: WorkspaceTurnManager,
    ownerWorkspaceId: string,
    requestedTaskIds: readonly string[]
  ): Promise<AwaitedWorkspaceTurnGroups> {
    const awaited = new Set<string>();
    const groupByTaskId = new Map<string, WorkspaceTurnGroup>();
    for (const taskId of requestedTaskIds) {
      if (awaited.has(taskId)) continue;
      const group = isWorkspaceTurnTaskId(taskId)
        ? await manager.getWorkspaceTurnGroup?.(ownerWorkspaceId, taskId)
        : null;
      if (group == null) {
        awaited.add(taskId);
        continue;
      }
      for (const member of group.members) {
        awaited.add(member.handleId);
        groupByTaskId.set(member.handleId, group);
      }
    }
    return new AwaitedWorkspaceTurnGroups([...awaited], groupByTaskId);
  }

  /**
   * Holds the awaited turns' wakes while the call runs (holdWorkspaceTurnWakes): a wake would only
   * repeat a result this call returns, and a candidate's wake is retired only once the call
   * returned its whole group (retireReturnedCandidates).
   */
  holdWakes(manager: WorkspaceTurnManager, ownerWorkspaceId: string) {
    const hold = manager.holdWorkspaceTurnWakes?.(ownerWorkspaceId);
    for (const taskId of this.taskIds) {
      if (isWorkspaceTurnTaskId(taskId)) hold?.add(taskId);
    }
    return hold;
  }

  get unitCount(): number {
    return new Set(this.taskIds.map((taskId) => this.unitOf(taskId))).size;
  }

  /** Units whose every member is done: a lone task completed, a group's candidates all settled. */
  countCompletedUnits(results: ReadonlyMap<string, { status: string }>): number {
    const open = new Set<string>();
    for (const taskId of this.taskIds) {
      const result = results.get(taskId);
      const done = this.groupByTaskId.has(taskId)
        ? isSettledCandidateResult(result)
        : result?.status === "completed";
      if (!done) open.add(this.unitOf(taskId));
    }
    return this.unitCount - open.size;
  }

  /**
   * Re-reads the groups once every awaited result is in. A group that still creates a candidate,
   * or has a member this call did not await (created after it began), returns nothing yet: its
   * results go out once, with the whole group. So does every group of an interrupted call. Its
   * waits end as "error", which reads as settled, but its return reaches nobody.
   */
  async refresh(
    manager: WorkspaceTurnManager,
    ownerWorkspaceId: string,
    abortSignal: AbortSignal | undefined
  ): Promise<void> {
    this.interrupted = abortSignal?.aborted === true;
    const groups = new Map([...this.groupByTaskId.values()].map((group) => [group.groupId, group]));
    for (const group of groups.values()) {
      const current = await manager.getWorkspaceTurnGroup?.(
        ownerWorkspaceId,
        group.members[0].handleId
      );
      if (
        current != null &&
        (current.creating ||
          current.members.some((member) => !this.groupByTaskId.has(member.handleId)))
      ) {
        this.incompleteGroupIds.add(group.groupId);
      }
    }
  }

  /**
   * The result a candidate shows while its group's results are held: a settled one while another
   * candidate of its group still runs, and every one after an interrupt. The group's wake brings
   * them instead (rearmHeldWakes).
   */
  heldResult(taskId: string, results: ReadonlyMap<string, { status: string }>) {
    const group = this.groupByTaskId.get(taskId);
    if (group == null) return null;
    if (!this.interrupted && !this.withholds(group, taskId, results)) return null;
    this.heldTaskIds.add(taskId);
    return {
      status: "running" as const,
      taskId,
      handleKind: "workspace_turn" as const,
      workspaceId: group.members.find((member) => member.handleId === taskId)?.workspaceId,
      note: this.interrupted
        ? `Interrupted; its result comes with its best-of group's wake (${group.total} candidates).`
        : `Finished; held until every candidate of its best-of group settles (${group.total} candidates).`,
    };
  }

  /** Whether a settled candidate's result waits for another candidate of its group. */
  private withholds(
    group: WorkspaceTurnGroup,
    taskId: string,
    results: ReadonlyMap<string, { status: string }>
  ): boolean {
    if (!isSettledCandidateResult(results.get(taskId))) return false;
    return (
      this.incompleteGroupIds.has(group.groupId) ||
      !group.members.every((member) => isSettledCandidateResult(results.get(member.handleId)))
    );
  }

  /**
   * Owes a wake for each candidate this call held back. One that settled during this call's wait
   * owed none, because its result went to the wait, so without this its group would wait for that
   * wake forever. The group sends it with the others once every candidate settled.
   */
  async rearmHeldWakes(taskService: TaskService, ownerWorkspaceId: string): Promise<void> {
    for (const taskId of this.heldTaskIds) {
      await taskService.markBackgroundWorkNotifyOnTerminal(taskId, ownerWorkspaceId);
    }
  }

  /**
   * Retires the wakes of the candidates this call returned: a candidate's wake goes only with its
   * whole group (markWorkspaceTurnTerminalAttentionConsumed), so a held group's keep waiting.
   */
  async retireReturnedCandidates(
    manager: WorkspaceTurnManager,
    workspaceId: string,
    results: ReadonlyArray<{ status: string; taskId?: unknown }>
  ): Promise<void> {
    for (const result of results) {
      const taskId = typeof result.taskId === "string" ? result.taskId : undefined;
      if (taskId == null || !this.groupByTaskId.has(taskId)) continue;
      if (!isSettledCandidateResult(result)) continue;
      const record = await manager.getWorkspaceTurnRecord(workspaceId, taskId);
      if (record == null) continue;
      await manager.markWorkspaceTurnTerminalAttentionConsumed?.({
        ownerWorkspaceId: workspaceId,
        consumingWorkspaceId: workspaceId,
        handleId: taskId,
        status: record.status,
        updatedAt: record.updatedAt,
        returnedWholeGroup: true,
      });
    }
  }

  private unitOf(taskId: string): string {
    const groupId = this.groupByTaskId.get(taskId)?.groupId;
    return groupId != null ? `group:${groupId}` : taskId;
  }
}

async function listAwaitableBashTasks(
  config: ToolConfiguration,
  taskService: TaskService | undefined,
  workspaceId: string,
  callerProcesses: ReadonlySet<string> | undefined
): Promise<string[]> {
  if (!config.backgroundProcessManager) return [];
  const ids: string[] = [];
  for (const proc of await config.backgroundProcessManager.list(
    taskService ? undefined : workspaceId
  )) {
    if (proc.status !== "running" || callerProcesses?.has(proc.id)) continue;
    if (await canReadBackgroundJob(taskService, workspaceId, proc.workspaceId))
      ids.push(toBashTaskId(proc.id));
  }
  return dedupeStrings(ids);
}

function awaitToolSpec(jobsOnly: boolean) {
  const { schema, description } = TOOL_DEFINITIONS.task_await;
  if (!jobsOnly) return { name: "task_await", inputSchema: schema, description };
  return {
    name: "job_await",
    inputSchema: JobAwaitToolArgsSchema,
    description:
      "Read this workspace's background output or wait for workflow runs. Use xum logs for workspace output.",
  };
}

function requestedTaskIds(
  args: z.infer<ReturnType<typeof awaitToolSpec>["inputSchema"]>,
  jobsOnly: boolean
) {
  const ids = "job_ids" in args ? args.job_ids : "task_ids" in args ? args.task_ids : undefined;
  if (!ids?.length) return null;
  if (jobsOnly && ids.some((id) => !fromBashTaskId(id) && !isWorkflowRunTaskId(id))) {
    throw new Error(
      "job_await only accepts bash process and workflow run IDs. Use xum logs for a workspace."
    );
  }
  return ids;
}

async function listAwaitableWorkflowRuns(config: ToolConfiguration, workspaceId: string) {
  if (config.workflowService?.listRuns == null) {
    return [];
  }

  const workflowRunIds: string[] = [];
  const runs = await config.workflowService.listRuns({ workspaceId });
  for (const rawRun of runs) {
    const parsed = WorkflowRunRecordSchema.safeParse(rawRun);
    if (
      !parsed.success ||
      !isActiveWorkflowRunStatus(parsed.data.status) ||
      isNestedWorkflowRun(parsed.data)
    ) {
      continue;
    }
    workflowRunIds.push(parsed.data.id);
  }
  return dedupeStrings(workflowRunIds);
}

async function listAwaitableWorkspaceTurns(
  workspaceTurnManager: WorkspaceTurnManager,
  taskService: TaskService | undefined,
  workspaceId: string
) {
  if (!taskService || workspaceTurnManager.listWorkspaceTurnTasks == null) {
    return [];
  }
  const turns = await workspaceTurnManager.listWorkspaceTurnTasks(workspaceId, {
    statuses: ["queued", "starting", "running"],
  });
  const publicTurnIds: string[] = [];
  for (const turn of turns) {
    // Reactivated sub-agents use private workspace-turn executions. The stable child task ID
    // already represents that work, so enumerating the internal handle would await it twice.
    if (await taskService.isDescendantAgentTask(workspaceId, turn.workspaceId)) {
      continue;
    }
    publicTurnIds.push(turn.handleId);
  }
  return publicTurnIds;
}

export const createTaskAwaitTool: ToolFactory = (config: ToolConfiguration) => {
  const clock = clockOf(config);
  const jobsOnly = config.bashVariant === "bashOnly";
  const { name, inputSchema, description } = awaitToolSpec(jobsOnly);
  return tool<z.infer<typeof inputSchema>, unknown, Record<string, unknown>>({
    description,
    inputSchema,
    execute: async (args, options): Promise<unknown> => {
      const { abortSignal } = options;
      const callerProcesses = bridgedCallOf(options)?.processIds;
      const workspaceId = requireWorkspaceId(config, "task_await");
      const taskService = requireTaskService(config, "task_await");
      const workspaceTurnManager = requireWorkspaceTurnManager(config, "task_await");

      const timeoutMs = coerceTimeoutMs(args.timeout_secs);
      // Preserve the documented 600s default when the model sends null
      // (Zod .default() only replaces undefined, not null).
      const timeoutSecsForBash = args.timeout_secs ?? 600;

      const requestedIds = requestedTaskIds(args, jobsOnly);
      const descendants = jobsOnly ? undefined : taskService;
      const activeDescendantAgentTaskIds =
        descendants?.listActiveDescendantAgentTaskIds(workspaceId, {
          excludeWorkflowTasks: true,
        }) ?? [];
      const isWorkflowOwnedDescendantAgentTask = async (taskId: string): Promise<boolean> =>
        (await taskService.isWorkflowOwnedDescendantAgentTask?.(workspaceId, taskId)) ?? false;

      const listInScopeBackgroundBashTaskIds = () =>
        listAwaitableBashTasks(config, descendants, workspaceId, callerProcesses);
      const listInScopeWorkflowRunIds = () => listAwaitableWorkflowRuns(config, workspaceId);
      const listInScopeWorkspaceTurnTaskIds = () =>
        listAwaitableWorkspaceTurns(workspaceTurnManager, descendants, workspaceId);
      const listInScopeAwaitableTaskIds = async (): Promise<string[]> => {
        const awaitableTaskIds = [...activeDescendantAgentTaskIds];
        awaitableTaskIds.push(...(await listInScopeWorkspaceTurnTaskIds()));
        awaitableTaskIds.push(...(await listInScopeBackgroundBashTaskIds()));
        awaitableTaskIds.push(...(await listInScopeWorkflowRunIds()));
        return dedupeStrings(awaitableTaskIds);
      };
      let suggestionBashTaskIdsPromise: Promise<string[]> | undefined;
      const getSuggestionBashTaskIds = async (): Promise<string[]> => {
        suggestionBashTaskIdsPromise ??= listInScopeBackgroundBashTaskIds().catch(() => []);
        return await suggestionBashTaskIdsPromise;
      };
      let suggestionWorkflowRunIdsPromise: Promise<string[]> | undefined;
      const getSuggestionWorkflowRunIds = async (): Promise<string[]> => {
        suggestionWorkflowRunIdsPromise ??= listInScopeWorkflowRunIds().catch(() => []);
        return await suggestionWorkflowRunIdsPromise;
      };
      const awaitedGroups = await AwaitedWorkspaceTurnGroups.resolve(
        workspaceTurnManager,
        workspaceId,
        requestedIds ? dedupeStrings(requestedIds) : await listInScopeAwaitableTaskIds()
      );
      const uniqueTaskIds = awaitedGroups.taskIds;
      using _wakeHold = awaitedGroups.holdWakes(workspaceTurnManager, workspaceId);

      const agentTaskIds = uniqueTaskIds.filter(
        (taskId) =>
          !taskId.startsWith("bash:") &&
          !isWorkflowRunTaskId(taskId) &&
          !isWorkspaceTurnTaskId(taskId)
      );
      const bulkFilter = taskService.filterDescendantAgentTaskIds?.bind(taskService);

      // Read patch artifacts lazily (after waiting) to avoid stale results. Patch generation
      // runs asynchronously (started in `finalizeAgentTaskReport` before waiters resolve), so
      // the artifact may still be "pending" at read time — task_apply_git_patch does a fresh read.
      const readGitFormatPatchArtifact = (childTaskId: string) =>
        readCallerPatch(config.workspaceSessionDir, childTaskId);

      // Agent task records currently store creation/report timestamps, but not a separate
      // running-start timestamp, so this elapsed value intentionally includes queued time.
      const getAgentTaskElapsedField = (taskId: string) =>
        withElapsedMs(getAgentTaskElapsedMs(taskService.getAgentTaskTimestamps?.(taskId)));

      const descendantAgentTaskIds =
        typeof bulkFilter === "function"
          ? await bulkFilter(workspaceId, agentTaskIds)
          : (
              await Promise.all(
                agentTaskIds.map(async (taskId) =>
                  (await taskService.isDescendantAgentTask(workspaceId, taskId)) ? taskId : null
                )
              )
            ).filter((taskId): taskId is string => typeof taskId === "string");

      const awaitableAgentTaskIds: string[] = [];
      for (const taskId of descendantAgentTaskIds) {
        if (await isWorkflowOwnedDescendantAgentTask(taskId)) {
          continue;
        }
        awaitableAgentTaskIds.push(taskId);
      }

      const descendantAgentTaskIdSet = new Set(awaitableAgentTaskIds);
      const rejectedAgentTaskIds = agentTaskIds.filter(
        (taskId) => !descendantAgentTaskIdSet.has(taskId)
      );
      const rejectedAgentTaskStatuses =
        rejectedAgentTaskIds.length > 0
          ? taskService.getAgentTaskStatuses(rejectedAgentTaskIds)
          : new Map<string, AgentTaskStatusLookup>();

      const getWorkflowRun = async (runId: string): Promise<WorkflowRunRecord | null> => {
        if (config.workflowService?.getRun == null) {
          throw new Error("workflowService not available for workflow run awaits");
        }
        const run = await config.workflowService.getRun({ workspaceId, runId });
        if (run == null) {
          return null;
        }
        return WorkflowRunRecordSchema.parse(run);
      };

      const markWorkflowTerminalAttentionConsumed = async (
        run: WorkflowRunRecord
      ): Promise<void> => {
        if (!isTerminalWorkflowRunStatus(run.status)) {
          return;
        }
        await taskService.markWorkflowRunTerminalAttentionSettled?.({
          ownerWorkspaceId: workspaceId,
          status: run.status,
          runId: run.id,
          runUpdatedAt: run.updatedAt,
          settledAs: "delivered",
        });
      };

      const awaitWorkflowRun = async (runId: string, taskSignal: AbortSignal) => {
        let run = await getWorkflowRun(runId);
        if (run == null) {
          return { status: "not_found" as const, taskId: runId };
        }
        if (timeoutMs === 0 || isTerminalWorkflowRunStatus(run.status)) {
          await markWorkflowTerminalAttentionConsumed(run);
          return buildWorkflowAwaitResult(run, jobsOnly);
        }

        const deadline = clock.nowMs() + (timeoutMs ?? DEFAULT_TASK_AWAIT_TIMEOUT_MS);
        while (!isTerminalWorkflowRunStatus(run.status)) {
          if (abortSignal?.aborted) {
            return { status: "error" as const, taskId: runId, error: "Interrupted" };
          }
          if (taskSignal.aborted || clock.nowMs() >= deadline) {
            return buildWorkflowAwaitResult(run, jobsOnly);
          }

          const remainingMs = Math.max(1, deadline - clock.nowMs());
          await waitForDelayOrAbort(
            clock,
            Math.min(WORKFLOW_AWAIT_POLL_INTERVAL_MS, remainingMs),
            taskSignal
          );
          if (taskSignal.aborted) {
            return buildWorkflowAwaitResult(run, jobsOnly);
          }

          const nextRun = await getWorkflowRun(runId);
          if (nextRun == null) {
            return { status: "not_found" as const, taskId: runId };
          }
          run = nextRun;
        }

        await markWorkflowTerminalAttentionConsumed(run);
        return buildWorkflowAwaitResult(run, jobsOnly);
      };

      // task_await resolves once `min_completed` tasks have completed (default 1 = return on the
      // first completion) rather than always blocking on every awaited task. Each task gets its
      // own AbortController chained to the tool-call signal so that, once we have enough
      // completions, we can detach the still-pending waiters/reads without terminating those
      // children — they keep running and remain re-awaitable later (reports stay cached in
      // TaskService and the child's bash poll is merely interrupted, not killed).
      const awaitOne = async (taskId: string, taskSignal: AbortSignal) => {
        const maybeProcessId = fromBashTaskId(taskId);
        if (taskId.startsWith("bash:") && !maybeProcessId) {
          return { status: "error" as const, taskId, error: "Invalid bash taskId." };
        }

        if (maybeProcessId) {
          if (callerProcesses?.has(maybeProcessId)) {
            return {
              status: "error" as const,
              taskId,
              error: "Cannot await the calling bash process.",
            };
          }
          if (!config.backgroundProcessManager) {
            return {
              status: "error" as const,
              taskId,
              error: "Background process manager not available",
            };
          }

          const proc = await config.backgroundProcessManager.getProcess(maybeProcessId);
          if (!proc) {
            return { status: "not_found" as const, taskId };
          }

          if (!(await canReadBackgroundJob(descendants, workspaceId, proc.workspaceId))) {
            return { status: "invalid_scope" as const, taskId };
          }

          const outputResult = await config.backgroundProcessManager.getOutput(
            maybeProcessId,
            args.filter ?? undefined,
            args.filter_exclude ?? undefined,
            timeoutSecsForBash,
            taskSignal,
            workspaceId,
            name,
            config.hasQueuedMessages
          );

          if (!outputResult.success) {
            return { status: "error" as const, taskId, error: outputResult.error };
          }

          if (outputResult.status === "running" || outputResult.status === "interrupted") {
            return {
              status: "running" as const,
              taskId,
              output: outputResult.output,
              elapsed_ms: outputResult.elapsed_ms,
              note: outputResult.note,
            };
          }

          return {
            status: "completed" as const,
            taskId,
            title: proc.displayName ?? proc.id,
            reportMarkdown: formatBashOutputReport({
              jobsOnly,
              processId: proc.id,
              status: outputResult.status,
              exitCode: outputResult.exitCode,
              output: outputResult.output,
            }),
            elapsed_ms: outputResult.elapsed_ms,
            exitCode: outputResult.exitCode,
            note: outputResult.note,
          };
        }

        const getAgentTaskExecutionId = taskService.getAgentTaskExecutionId?.bind(taskService);
        const workspaceTurnTaskId = isWorkspaceTurnTaskId(taskId)
          ? taskId
          : getAgentTaskExecutionId?.(taskId);
        if (workspaceTurnTaskId != null) {
          const isAgentContinuation = workspaceTurnTaskId !== taskId;
          const resolveAgentExecution =
            taskService.getDescendantAgentTaskExecutionSnapshot?.bind(taskService);
          const resolvedExecution =
            isAgentContinuation && resolveAgentExecution != null
              ? await resolveAgentExecution(workspaceId, taskId, {
                  consumingWorkspaceId: workspaceId,
                })
              : null;
          const workspaceTurnOwnerId = resolvedExecution?.ownerWorkspaceId ?? workspaceId;
          const getWorkspaceTurnSnapshotForAwait = () =>
            workspaceTurnManager.getWorkspaceTurnSnapshot(
              workspaceTurnOwnerId,
              workspaceTurnTaskId,
              {
                consumingWorkspaceId: workspaceId,
              }
            );
          const snapshot =
            resolvedExecution?.record ??
            (resolveAgentExecution == null || !isAgentContinuation
              ? await getWorkspaceTurnSnapshotForAwait()
              : null);
          if (snapshot == null) {
            const activeTaskIds = requestedIds
              ? await listInScopeWorkspaceTurnTaskIds().catch(() => undefined)
              : undefined;
            return {
              status: requestedIds ? ("invalid_scope" as const) : ("not_found" as const),
              taskId,
              activeTaskIds,
            };
          }
          const workspaceTurnIdentityFields = (targetWorkspaceId: string) =>
            isAgentContinuation
              ? {}
              : { handleKind: "workspace_turn" as const, workspaceId: targetWorkspaceId };
          const markWorkspaceTurnTerminalAttentionConsumed = async (record: {
            status: WorkspaceTurnTaskStatus;
            updatedAt: string;
          }): Promise<void> => {
            await workspaceTurnManager.markWorkspaceTurnTerminalAttentionConsumed?.({
              ownerWorkspaceId: workspaceTurnOwnerId,
              consumingWorkspaceId: workspaceId,
              handleId: workspaceTurnTaskId,
              status: record.status,
              updatedAt: record.updatedAt,
            });
          };
          const completedWorkspaceTurnHandBack = (turn: {
            workspaceId: string;
            lateAfter?: string;
          }) =>
            isAgentContinuation
              ? continuedAgentHandBack(config.workspaceSessionDir, taskId, turn.lateAfter)
              : workspaceTurnHandBack(workspaceTurnManager, config.workspaceSessionDir, {
                  targetWorkspaceId: turn.workspaceId,
                  ownerWorkspaceId: workspaceTurnOwnerId,
                  lateAfter: turn.lateAfter,
                });
          // task_await returns the terminal "completed" workspace-turn result from
          // several await paths (immediate snapshot, task-signal abort race, timeout
          // race, and generic wait rejection). Build the shared shape once so those
          // paths cannot drift on the reported fields or fallback copy.
          // Report provenance: the turn ran in the target workspace, whose active
          // segment is the report's context (see taskReportProvenance).
          // Classified when a completed result is BUILT, never ahead of a wait:
          // the turn can read a project skill while this call awaits it, and a
          // verdict cached before the wait would miss that read. Workspace-turn
          // handles persist no report provenance, so the target's history is
          // the source each time.
          const classifyWorkspaceTurnReport = async (targetWorkspaceId: string) => ({
            carries: await workspaceHistoryCarriesProjectSkillContent(config, targetWorkspaceId),
            excludes: await toolExcludesProjectSkillContent(config),
          });
          const completedWorkspaceTurnResult = async (record: WorkspaceTurnSnapshot) => ({
            status: "completed" as const,
            taskId,
            ...workspaceTurnIdentityFields(record.workspaceId),
            ...applyTaskReportProvenance(
              {
                reportMarkdown:
                  record.reportMarkdown ?? "Workspace turn completed without final text output.",
                title: record.title,
              },
              await classifyWorkspaceTurnReport(record.workspaceId)
            ),
            messageId: record.messageId,
            finalMessageRef: knownFinalMessageRefFields(record.finalMessageRef),
            ...(await completedWorkspaceTurnHandBack(record)),
          });
          // Interrupted handles persist a human-readable reason (e.g. "superseded by
          // new input in the target workspace") that lets the owner distinguish
          // supersession from an explicit cancellation — surface it in the note.
          const interruptedWorkspaceTurnResult = (record: WorkspaceTurnTaskHandleRecord) => ({
            status: "interrupted" as const,
            taskId,
            ...workspaceTurnIdentityFields(record.workspaceId),
            note:
              record.error != null && record.error.length > 0
                ? `Workspace turn was interrupted: ${record.error}. The full workspace is preserved.`
                : "Workspace turn was interrupted. The full workspace is preserved.",
          });
          if (timeoutMs === 0 || !isActiveWorkspaceTurnTaskStatus(snapshot.status)) {
            if (snapshot.status === "completed") {
              await markWorkspaceTurnTerminalAttentionConsumed(snapshot);
              return await completedWorkspaceTurnResult(snapshot);
            }
            if (snapshot.status === "interrupted") {
              await markWorkspaceTurnTerminalAttentionConsumed(snapshot);
              return interruptedWorkspaceTurnResult(snapshot);
            }
            if (snapshot.status === "error") {
              await markWorkspaceTurnTerminalAttentionConsumed(snapshot);
              return {
                status: "error" as const,
                taskId,
                error: snapshot.error ?? WORKSPACE_TURN_DEFAULT_ERROR,
              };
            }
          }
          if (timeoutMs === 0) {
            return {
              status: snapshot.status as "queued" | "starting" | "running",
              taskId,
              ...workspaceTurnIdentityFields(snapshot.workspaceId),
              note: "Workspace turn is still running.",
            };
          }
          try {
            const report = await workspaceTurnManager.waitForWorkspaceTurn(workspaceTurnTaskId, {
              timeoutMs: timeoutMs ?? DEFAULT_TASK_AWAIT_TIMEOUT_MS,
              abortSignal: taskSignal,
              requestingWorkspaceId: workspaceId,
              ownerWorkspaceId: workspaceTurnOwnerId,
              backgroundOnMessageQueued: true,
            });
            await markWorkspaceTurnTerminalAttentionConsumed({
              status: "completed",
              updatedAt: report.updatedAt,
            });
            return {
              status: "completed" as const,
              taskId,
              ...workspaceTurnIdentityFields(report.workspaceId),
              ...applyTaskReportProvenance(
                { reportMarkdown: report.reportMarkdown, title: report.title },
                await classifyWorkspaceTurnReport(report.workspaceId)
              ),
              messageId: report.messageId,
              finalMessageRef: report.finalMessageRef,
              ...(await completedWorkspaceTurnHandBack(report)),
            };
          } catch (error: unknown) {
            const message = getErrorMessage(error);
            if (error instanceof ForegroundWaitBackgroundedError) {
              const latest = await getWorkspaceTurnSnapshotForAwait();
              const status =
                latest != null && isActiveWorkspaceTurnTaskStatus(latest.status)
                  ? latest.status
                  : ("running" as const);
              return {
                status,
                taskId,
                ...(latest?.workspaceId != null
                  ? workspaceTurnIdentityFields(latest.workspaceId)
                  : {}),
                note: "Workspace turn sent to background because a new message was queued. Use task_await to monitor progress.",
              };
            }
            if (abortSignal?.aborted) {
              return { status: "error" as const, taskId, error: "Interrupted" };
            }
            if (taskSignal.aborted) {
              const latest = await getWorkspaceTurnSnapshotForAwait();
              if (latest == null) return { status: "not_found" as const, taskId };
              if (latest.status === "completed") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return await completedWorkspaceTurnResult(latest);
              }
              if (latest.status === "error") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return {
                  status: "error" as const,
                  taskId,
                  error: latest.error ?? WORKSPACE_TURN_DEFAULT_ERROR,
                };
              }
              if (latest.status === "interrupted") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return interruptedWorkspaceTurnResult(latest);
              }
              return {
                status: latest.status,
                taskId,
                ...workspaceTurnIdentityFields(latest.workspaceId),
                note: "Workspace turn await detached; task continues in background.",
              };
            }
            if (/timed out/i.test(message)) {
              const latest = await getWorkspaceTurnSnapshotForAwait();
              if (latest == null) return { status: "not_found" as const, taskId };
              if (latest.status === "completed") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return await completedWorkspaceTurnResult(latest);
              }
              if (latest.status === "error") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return {
                  status: "error" as const,
                  taskId,
                  error: latest.error ?? WORKSPACE_TURN_DEFAULT_ERROR,
                };
              }
              if (latest.status === "interrupted") {
                await markWorkspaceTurnTerminalAttentionConsumed(latest);
                return interruptedWorkspaceTurnResult(latest);
              }
              return {
                status: latest.status,
                taskId,
                ...workspaceTurnIdentityFields(latest.workspaceId),
              };
            }
            if (/out of scope/i.test(message) || /not found/i.test(message)) {
              return { status: "invalid_scope" as const, taskId };
            }
            const latest = await getWorkspaceTurnSnapshotForAwait().catch(() => null);
            if (latest?.status === "completed") {
              await markWorkspaceTurnTerminalAttentionConsumed(latest);
              return await completedWorkspaceTurnResult(latest);
            }
            if (latest?.status === "error") {
              await markWorkspaceTurnTerminalAttentionConsumed(latest);
              return {
                status: "error" as const,
                taskId,
                error: latest.error ?? WORKSPACE_TURN_DEFAULT_ERROR,
              };
            }
            if (latest?.status === "interrupted") {
              await markWorkspaceTurnTerminalAttentionConsumed(latest);
              return interruptedWorkspaceTurnResult(latest);
            }
            return { status: "error" as const, taskId, error: message };
          }
        }

        if (isWorkflowRunTaskId(taskId)) {
          return await awaitWorkflowRun(taskId, taskSignal);
        }

        if (!descendantAgentTaskIdSet.has(taskId)) {
          const lookup = rejectedAgentTaskStatuses.get(taskId);
          const activeTaskIds =
            activeDescendantAgentTaskIds.length > 0 ? activeDescendantAgentTaskIds : undefined;
          if (requestedIds) {
            const suggestedTaskIds = dedupeStrings([
              ...activeDescendantAgentTaskIds,
              ...(await listInScopeWorkspaceTurnTaskIds().catch(() => [])),
              ...(await getSuggestionBashTaskIds()),
              ...(await getSuggestionWorkflowRunIds()),
            ]);
            if (suggestedTaskIds.length > 0) {
              return buildTaskAwaitSequencingError(taskId, suggestedTaskIds);
            }
          }
          if (!lookup?.exists) {
            return { status: "not_found" as const, taskId, activeTaskIds };
          }
          return { status: "invalid_scope" as const, taskId, activeTaskIds };
        }

        // When timeout_secs=0 (or rounds down to 0ms), task_await should be non-blocking.
        // `waitForAgentReport` asserts timeoutMs > 0, so handle 0 explicitly by returning the
        // current task status instead of awaiting.
        if (timeoutMs === 0) {
          const status = taskService.getAgentTaskStatus(taskId);
          if (isAgentTaskActiveStatus(status)) {
            return { status, taskId, ...getAgentTaskElapsedField(taskId) };
          }

          // Best-effort: the task might already have a cached report (even if its workspace was
          // cleaned up). Avoid blocking when it isn't available.
          try {
            const report = await taskService.waitForAgentReport(taskId, {
              timeoutMs: 1,
              abortSignal: taskSignal,
              requestingWorkspaceId: workspaceId,
              backgroundOnMessageQueued: true,
            });

            const gitFormatPatch = await readGitFormatPatchArtifact(taskId);
            const provenance = {
              carries: report.carriesProjectSkillContent === true,
              excludes: await toolExcludesProjectSkillContent(config),
            };
            return {
              status: "completed" as const,
              taskId,
              ...applyTaskReportProvenance(
                {
                  reportMarkdown: report.reportMarkdown,
                  structuredOutput: report.structuredOutput,
                  title: report.title,
                },
                provenance
              ),
              ...(report.model != null ? { modelString: report.model } : {}),
              ...(report.thinkingLevel != null ? { thinkingLevel: report.thinkingLevel } : {}),
              ...getAgentTaskElapsedField(taskId),
              // The patch can embed the same derived text (a commit message, a
              // file the child wrote): withheld together with the report.
              ...(gitFormatPatch && !taskReportWithheld(provenance)
                ? { artifacts: { gitFormatPatch } }
                : {}),
              note: COMPLETED_REPORT_REFETCH_NOTE,
            };
          } catch (error: unknown) {
            const message = getErrorMessage(error);
            if (/not found/i.test(message)) {
              return { status: "not_found" as const, taskId };
            }
            return { status: "error" as const, taskId, error: message };
          }
        }

        try {
          const report = await taskService.waitForAgentReport(taskId, {
            timeoutMs,
            abortSignal: taskSignal,
            requestingWorkspaceId: workspaceId,
            backgroundOnMessageQueued: true,
          });

          const gitFormatPatch = await readGitFormatPatchArtifact(taskId);
          // Provenance persisted with the report (TaskService reads a legacy
          // report as carrying): withheld when this turn excludes project
          // skill content, stamped otherwise.
          const provenance = {
            carries: report.carriesProjectSkillContent === true,
            excludes: await toolExcludesProjectSkillContent(config),
          };
          return {
            status: "completed" as const,
            taskId,
            ...applyTaskReportProvenance(
              {
                reportMarkdown: report.reportMarkdown,
                structuredOutput: report.structuredOutput,
                title: report.title,
              },
              provenance
            ),
            ...(report.model != null ? { modelString: report.model } : {}),
            ...(report.thinkingLevel != null ? { thinkingLevel: report.thinkingLevel } : {}),
            ...getAgentTaskElapsedField(taskId),
            // The patch can embed the same derived text (a commit message, a
            // file the child wrote): withheld together with the report.
            ...(gitFormatPatch && !taskReportWithheld(provenance)
              ? { artifacts: { gitFormatPatch } }
              : {}),
            note: COMPLETED_REPORT_REFETCH_NOTE,
          };
        } catch (error: unknown) {
          if (error instanceof ForegroundWaitBackgroundedError) {
            const currentStatus = taskService.getAgentTaskStatus(taskId);
            const normalizedStatus = isAgentTaskActiveStatus(currentStatus)
              ? currentStatus
              : ("running" as const);
            return {
              status: normalizedStatus,
              taskId,
              ...getAgentTaskElapsedField(taskId),
              note: "Task sent to background because a new message was queued. Use task_await to monitor progress.",
            };
          }

          if (abortSignal?.aborted) {
            return { status: "error" as const, taskId, error: "Interrupted" };
          }

          // Intentional early-stop: this task's per-task signal was aborted because
          // `min_completed` was already satisfied by other tasks (the outer tool-call signal is
          // not aborted). The child keeps running and its report stays re-awaitable on a later
          // task_await call, so report a live status snapshot instead of an error.
          if (taskSignal.aborted) {
            const status = taskService.getAgentTaskStatus(taskId);
            const normalizedStatus = isAgentTaskActiveStatus(status)
              ? status
              : ("running" as const);
            return { status: normalizedStatus, taskId, ...getAgentTaskElapsedField(taskId) };
          }

          const message = getErrorMessage(error);
          if (/not found/i.test(message)) {
            return { status: "not_found" as const, taskId };
          }
          if (/timed out/i.test(message)) {
            const status = taskService.getAgentTaskStatus(taskId);
            if (isAgentTaskActiveStatus(status)) {
              return { status, taskId, ...getAgentTaskElapsedField(taskId) };
            }
            if (!status) {
              return { status: "not_found" as const, taskId };
            }
            return {
              status: "error" as const,
              taskId,
              error: `Task status is '${status}' (not awaitable via task_await).`,
            };
          }
          return { status: "error" as const, taskId, error: message };
        }
      };

      const requestedMinCompleted = typeof args.min_completed === "number" ? args.min_completed : 1;
      // Clamp to [1, number of awaited units]; values above the count behave like "wait for all".
      // A best-of group of workspace turns is one unit (AwaitedWorkspaceTurnGroups).
      // timeout_secs=0 is an explicit non-blocking snapshot of every task, so never early-return
      // there — wait for all per-task results (which all resolve immediately) instead.
      const unitCount = awaitedGroups.unitCount;
      const wantCount =
        timeoutMs === 0
          ? Math.max(unitCount, 1)
          : Math.min(Math.max(requestedMinCompleted, 1), Math.max(unitCount, 1));

      const taskControllers = new Map<string, AbortController>();
      for (const taskId of uniqueTaskIds) {
        const controller = new AbortController();
        // Propagate a real tool-call interrupt to every per-task wait.
        if (abortSignal) {
          if (abortSignal.aborted) {
            controller.abort();
          } else {
            abortSignal.addEventListener("abort", () => controller.abort(), { once: true });
          }
        }
        taskControllers.set(taskId, controller);
      }

      const resultsByTaskId = new Map<string, Awaited<ReturnType<typeof awaitOne>>>();
      let completedCount = 0;
      const taskPromises = uniqueTaskIds.map((taskId) => {
        // awaitOne resolves to a result object for every documented path, but a few calls (e.g. the
        // bash getProcess/getOutput reads) run outside its internal try/catch and could reject.
        // Convert any stray rejection into an `error` result so the task still counts as settled —
        // otherwise the gate below could never reach `wantCount` or "all settled" and would stall.
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        const promise = awaitOne(taskId, taskControllers.get(taskId)!.signal).catch(
          (error: unknown): Awaited<ReturnType<typeof awaitOne>> => ({
            status: "error",
            taskId,
            error: getErrorMessage(error),
          })
        );
        // Record results as they settle so we can both count completions and assemble the final
        // array. Registered before the gate listener below, so recording always runs first for a
        // given promise.
        void promise.then((res) => {
          resultsByTaskId.set(taskId, res);
          completedCount = awaitedGroups.countCompletedUnits(resultsByTaskId);
        });
        return promise;
      });

      // Resolve once `wantCount` tasks have completed, or every awaited task has otherwise settled
      // (failed/interrupted/timed out) — so an unreachable threshold still returns promptly.
      await new Promise<void>((resolveGate) => {
        if (uniqueTaskIds.length === 0) {
          resolveGate();
          return;
        }
        let gateResolved = false;
        const checkGate = () => {
          if (gateResolved) return;
          if (completedCount >= wantCount || resultsByTaskId.size >= uniqueTaskIds.length) {
            gateResolved = true;
            resolveGate();
          }
        };
        for (const promise of taskPromises) {
          void promise.then(checkGate, checkGate);
        }
      });

      // Detach the still-pending waiters/reads for tasks we are not returning as completed.
      // Aborting only removes the in-memory waiter (and interrupts a bash poll); the child keeps
      // running and its report stays cached for a later task_await call.
      for (const [taskId, controller] of taskControllers) {
        if (!resultsByTaskId.has(taskId)) {
          controller.abort();
        }
      }

      // Aborted waits resolve to live-status snapshots (agent) or running output (bash); wait for
      // those to land so every awaited task has a result before assembling the ordered array.
      await Promise.all(taskPromises);

      await awaitedGroups.refresh(workspaceTurnManager, workspaceId, abortSignal);
      const results = uniqueTaskIds.map((taskId) => {
        const result = resultsByTaskId.get(taskId);
        assert(result != null, "every awaited task has a result once all promises settled");
        // A candidate whose group still runs is held: its result goes out with the group's.
        const held = awaitedGroups.heldResult(taskId, resultsByTaskId);
        if (held != null) return held;
        return pageCompletedReport(withUserWaitNote(result), args.offset_chars, jobsOnly);
      });
      await awaitedGroups.retireReturnedCandidates(workspaceTurnManager, workspaceId, results);
      await awaitedGroups.rearmHeldWakes(taskService, workspaceId);

      const parsed = parseToolResult(TaskAwaitToolResultSchema, { results }, "task_await");
      return jobsOnly
        ? { results: parsed.results.map(({ taskId, ...row }) => ({ jobId: taskId, ...row })) }
        : parsed;
    },
  });
};
