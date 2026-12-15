import type { TaskAttemptOutcome, TaskAttemptSettlement } from "@/common/types/tasks";
import type { ParsedThinkingInput } from "@/common/types/thinking";
import assert from "@/common/utils/assert";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { isWorkspaceTurnTaskId } from "@/node/services/taskHandleStore";
import type { TaskCreateResult, TaskRetiresClaim } from "@/node/services/taskService";
import type {
  WorkflowAgentResult,
  WorkflowAgentSpec,
  WorkflowAgentWaitOptions,
  WorkflowApplyPatchSpec,
  WorkflowTaskAdapter,
} from "./WorkflowRunner";
import {
  taskGitPatchEngine,
  type TaskApplyGitPatchArgs,
  type TaskApplyGitPatchResult,
  type TaskGitPatchApplyConfig,
  type TaskGitPatchEngine,
} from "@/node/services/taskGitPatchEngine";
import { WorkflowStepTurns, type WorkflowStepTurnHost } from "./WorkflowStepTurns";

export const DEFAULT_WORKFLOW_AGENT_ID = "exec";

interface CreatedAgentTask {
  taskId: string;
  status: "queued" | "starting" | "running";
}

interface AgentTaskLifecycle {
  onTaskCreated?: (index: number, taskId: string) => Promise<void> | void;
  abortSignal?: AbortSignal;
  retires?: ReadonlyArray<TaskRetiresClaim | undefined>;
}

// Shared shape for agent task creation so the single-step `create` and the
// batched `createMany` stay in lockstep; adding a field (e.g. onRefusal) in one
// place must not silently diverge from the other.
interface WorkflowTaskCreateArgs {
  parentWorkspaceId: string;
  kind: "agent";
  agentId: string;
  prompt: string;
  title: string;
  workflowTask: {
    runId: string;
    stepId: string;
    workflowName?: string;
    outputSchema?: unknown;
  };
  modelString?: string;
  thinkingLevel?: ParsedThinkingInput;
  isolation?: "fork" | "none";
  onRefusal?: "fail" | "fallback";
}

/** Report shape shared by every TaskService read the adapter maps onto WorkflowAgentResult. */
interface WorkflowTaskReport {
  reportMarkdown: string;
  title?: string;
  structuredOutput?: unknown;
  planFilePath?: string;
}

interface WorkflowTaskServiceLike {
  create(
    args: WorkflowTaskCreateArgs
  ): Promise<{ success: true; data: TaskCreateResult } | { success: false; error: string }>;
  createMany?(
    args: WorkflowTaskCreateArgs[],
    options?: {
      onTaskReserved?: (index: number, result: TaskCreateResult) => Promise<void> | void;
      /** Cancels the reservation's admission stages; entered checkpoint/config writes finish. */
      abortSignal?: AbortSignal;
      /** Single-use publication of replacements (see TaskService.claimRetiredAttempt). */
      retires?: ReadonlyArray<TaskRetiresClaim | undefined>;
    }
  ): Promise<{ success: true; data: TaskCreateResult[] } | { success: false; error: string }>;
  /**
   * Workflow claim retiring a prior child's attempt before its replacement is reserved. Optional
   * like the other authority reads: without it the adapter exposes no claim capability and the
   * runner never replaces a child (unresolved), so no replacement is ever unclaimed.
   */
  claimRetiredAttempt?(
    taskId: string,
    attemptId: string,
    claimant: { runId: string; stepId: string; inputHash: string }
  ): Promise<{ success: true; data: { nonce: string } } | { success: false; error: string }>;
  tombstoneUnpublishedReservation?(
    parentWorkspaceId: string,
    taskId: string
  ): Promise<{ success: true; data: void } | { success: false; error: string }>;
  waitForAgentReport(
    taskId: string,
    options: WorkflowAgentWaitOptions & {
      requestingWorkspaceId: string;
      backgroundOnMessageQueued: boolean;
    }
  ): Promise<WorkflowTaskReport>;
  /**
   * Authoritative attempt outcome (report publication and termination evidence read under one
   * serialization). Optional so a TaskService without it yields no capability, never a guess.
   */
  readAttemptOutcome?(
    taskId: string,
    options?: { requestingWorkspaceId?: string }
  ): Promise<TaskAttemptOutcome<WorkflowTaskReport>>;
  waitForAttemptSettlement?(
    taskId: string,
    options: { abortSignal?: AbortSignal; timeoutMs: number; requestingWorkspaceId?: string }
  ): Promise<TaskAttemptSettlement<WorkflowTaskReport>>;
  requestAgentFinalReportForTimeout?(
    taskId: string,
    options: {
      workflowRunId: string;
      stepId: string;
      inputHash: string;
      finalizationToken: string;
      finalInstructions?: string;
    }
  ): Promise<"prompted" | "queued" | "already_reported" | "not_active">;
  failAgentTaskForHardTimeout?(
    taskId: string,
    options: {
      workflowRunId: string;
      stepId: string;
      inputHash: string;
      reason: string;
    }
  ): Promise<void>;
  terminateAllDescendantAgentTasks?(
    workspaceId: string,
    options?: { workflowRunId?: string; onStopsReleased?: () => Promise<void> }
  ): Promise<string[]>;
  withGitPatchArtifactOperationLock?<T>(taskId: string, operation: () => Promise<T>): Promise<T>;
  markWorkflowRunEnded?(workflowRunId: string): Promise<void>;
  /**
   * The turns a step can run on instead of a sub-agent (WorkflowStepTurns). Without it every step
   * is a sub-agent, and a journaled turn (wst_) cannot be read or awaited.
   */
  workflowStepTurnHost?(): WorkflowStepTurnHost | undefined;
}

export interface WorkflowTaskServiceAdapterOptions {
  taskService: WorkflowTaskServiceLike;
  parentWorkspaceId: string;
  workflowRunId: string;
  /**
   * Human-readable workflow display name, stamped onto spawned tasks so the
   * sidebar can label workflow run groups. Optional: interrupt-only adapters
   * and legacy call sites may not know the name.
   */
  workflowName?: string;
  defaultAgentId: string;
  modelString?: string;
  thinkingLevel?: ParsedThinkingInput;
  patchToolConfig?: TaskGitPatchApplyConfig;
  patchEngine?: Pick<TaskGitPatchEngine, "applyPatch">;
  getProjectTrusted?: () => boolean | Promise<boolean>;
}

/**
 * The adapter production wires (the WorkflowService and turnRequestBuilder task adapter
 * factories). Replacement capabilities stay optional on the adapter so test stubs need not grow
 * them, and the runner treats their absence as "never replace" (the step stays unresolved). A real
 * backend missing them would silently strand every no-report step instead, so fail at wiring.
 */
export function createProductionWorkflowTaskAdapter(
  options: WorkflowTaskServiceAdapterOptions
): WorkflowTaskServiceAdapter {
  const adapter = new WorkflowTaskServiceAdapter(options);
  assert(
    adapter.claimRetiredAttempt != null && options.taskService.createMany != null,
    "createProductionWorkflowTaskAdapter: the task service must retire attempts (claimRetiredAttempt) and publish replacements (createMany)"
  );
  assert(
    adapter.tombstoneUnpublishedTask != null,
    "createProductionWorkflowTaskAdapter: the task service must tombstone unpublished reservations (tombstoneUnpublishedReservation)"
  );
  return adapter;
}

export class WorkflowTaskServiceAdapter implements WorkflowTaskAdapter {
  private readonly taskService: WorkflowTaskServiceLike;
  private readonly parentWorkspaceId: string;
  private readonly workflowRunId: string;
  private readonly workflowName?: string;
  private readonly defaultAgentId: string;
  private readonly patchToolConfig?: TaskGitPatchApplyConfig;
  private readonly patchEngine: Pick<TaskGitPatchEngine, "applyPatch">;
  private readonly getProjectTrusted?: () => boolean | Promise<boolean>;
  private readonly patchApplyMutex = new AsyncMutex();
  private readonly modelString?: string;
  private readonly thinkingLevel?: ParsedThinkingInput;
  private readonly stepTurns?: WorkflowStepTurns;
  // Present only when the TaskService can answer authoritatively. The runner treats an absent
  // capability as unavailable authority (indeterminate), so these must never be stubbed.
  readonly readSettledAgentResult?: (
    taskId: string
  ) => Promise<TaskAttemptOutcome<WorkflowAgentResult>>;
  readonly waitForAttemptSettlement?: (
    taskId: string,
    options: { abortSignal?: AbortSignal; timeoutMs: number }
  ) => Promise<TaskAttemptSettlement<WorkflowAgentResult>>;
  readonly claimRetiredAttempt?: (
    taskId: string,
    attemptId: string,
    claimant: { stepId: string; inputHash: string }
  ) => Promise<{ success: true; nonce: string } | { success: false; error: string }>;

  readonly tombstoneUnpublishedTask?: (
    taskId: string
  ) => Promise<{ success: true } | { success: false; error: string }>;

  constructor(options: WorkflowTaskServiceAdapterOptions) {
    assert(
      options.parentWorkspaceId.length > 0,
      "WorkflowTaskServiceAdapter: parentWorkspaceId is required"
    );
    assert(
      options.workflowRunId.length > 0,
      "WorkflowTaskServiceAdapter: workflowRunId is required"
    );
    assert(
      options.defaultAgentId.length > 0,
      "WorkflowTaskServiceAdapter: defaultAgentId is required"
    );
    this.taskService = options.taskService;
    this.parentWorkspaceId = options.parentWorkspaceId;
    this.workflowRunId = options.workflowRunId;
    this.workflowName = options.workflowName;
    this.defaultAgentId = options.defaultAgentId;
    this.patchToolConfig = options.patchToolConfig;
    this.patchEngine = options.patchEngine ?? taskGitPatchEngine;
    this.getProjectTrusted = options.getProjectTrusted;
    this.modelString = options.modelString;
    this.thinkingLevel = options.thinkingLevel;
    this.stepTurns = stepTurnsFor(options);
    // Each capability is bound only when the TaskService has its authority (see above). A wst_
    // task ID is a step on a turn, which the handle path answers instead.
    const taskService = options.taskService;
    if (taskService.readAttemptOutcome != null) {
      this.readSettledAgentResult = (taskId) => this.readOutcome(taskId);
    }
    if (taskService.claimRetiredAttempt != null) {
      this.claimRetiredAttempt = (taskId, attemptId, claimant) =>
        this.claimRetired(taskId, attemptId, claimant);
    }
    if (taskService.tombstoneUnpublishedReservation != null) {
      this.tombstoneUnpublishedTask = (taskId) => this.tombstoneUnpublished(taskId);
    }
    if (taskService.waitForAttemptSettlement != null) {
      this.waitForAttemptSettlement = (taskId, waitOptions) =>
        this.waitForSettlement(taskId, waitOptions);
    }
  }

  private async readOutcome(taskId: string): Promise<TaskAttemptOutcome<WorkflowAgentResult>> {
    assert(taskId.length > 0, "WorkflowTaskServiceAdapter.readSettledAgentResult: taskId");
    assert(this.taskService.readAttemptOutcome != null, "readAttemptOutcome capability vanished");
    if (isWorkspaceTurnTaskId(taskId)) return await this.requireStepTurns().readOutcome(taskId);
    // Read on behalf of the workflow parent: reports stay addressable after the child's
    // config entry is cleaned up, which is exactly when a resume needs them.
    const outcome = await this.taskService.readAttemptOutcome(taskId, {
      requestingWorkspaceId: this.parentWorkspaceId,
    });
    return this.mapAttemptOutcome(taskId, outcome);
  }

  private async claimRetired(
    taskId: string,
    attemptId: string,
    claimant: { stepId: string; inputHash: string }
  ): Promise<{ success: true; nonce: string } | { success: false; error: string }> {
    assert(taskId.length > 0, "WorkflowTaskServiceAdapter.claimRetiredAttempt: taskId");
    assert(this.taskService.claimRetiredAttempt != null, "claimRetiredAttempt capability vanished");
    if (isWorkspaceTurnTaskId(taskId)) {
      return await this.requireStepTurns().claimRetired(taskId, attemptId);
    }
    const claimed = await this.taskService.claimRetiredAttempt(taskId, attemptId, {
      runId: this.workflowRunId,
      stepId: claimant.stepId,
      inputHash: claimant.inputHash,
    });
    return claimed.success ? { success: true, nonce: claimed.data.nonce } : claimed;
  }

  private async tombstoneUnpublished(
    taskId: string
  ): Promise<{ success: true } | { success: false; error: string }> {
    assert(taskId.length > 0, "WorkflowTaskServiceAdapter.tombstoneUnpublishedTask: taskId");
    assert(
      this.taskService.tombstoneUnpublishedReservation != null,
      "tombstoneUnpublishedReservation capability vanished"
    );
    if (isWorkspaceTurnTaskId(taskId)) return await this.requireStepTurns().tombstone(taskId);
    // The run's children are always reserved under this parent, so its row carries the
    // tombstone their publishing commit checks.
    const tombstoned = await this.taskService.tombstoneUnpublishedReservation(
      this.parentWorkspaceId,
      taskId
    );
    return tombstoned.success ? { success: true } : tombstoned;
  }

  private async waitForSettlement(
    taskId: string,
    waitOptions: { abortSignal?: AbortSignal; timeoutMs: number }
  ): Promise<TaskAttemptSettlement<WorkflowAgentResult>> {
    assert(taskId.length > 0, "WorkflowTaskServiceAdapter.waitForAttemptSettlement: taskId");
    assert(waitOptions.timeoutMs > 0, "waitForAttemptSettlement requires a positive bound");
    assert(
      this.taskService.waitForAttemptSettlement != null,
      "waitForAttemptSettlement capability vanished"
    );
    if (isWorkspaceTurnTaskId(taskId)) {
      return await this.requireStepTurns().waitForSettlement(taskId, waitOptions);
    }
    const settlement = await this.taskService.waitForAttemptSettlement(taskId, {
      ...(waitOptions.abortSignal != null ? { abortSignal: waitOptions.abortSignal } : {}),
      timeoutMs: waitOptions.timeoutMs,
      requestingWorkspaceId: this.parentWorkspaceId,
    });
    return settlement.kind === "timeout" ? settlement : this.mapAttemptOutcome(taskId, settlement);
  }

  /**
   * The handle path for a journaled turn (wst_). Every production task service has one; a turn
   * journaled under one that lacks it cannot be read, which the runner treats as indeterminate.
   */
  private requireStepTurns(): WorkflowStepTurns {
    if (this.stepTurns == null) {
      throw new Error("WorkflowTaskServiceAdapter: this task service cannot run steps on turns");
    }
    return this.stepTurns;
  }

  private mapAttemptOutcome(
    taskId: string,
    outcome: TaskAttemptOutcome<WorkflowTaskReport>
  ): TaskAttemptOutcome<WorkflowAgentResult> {
    return outcome.kind === "reported"
      ? { kind: "reported", report: toWorkflowAgentResult(taskId, outcome.report) }
      : outcome;
  }

  async applyPatch(
    spec: WorkflowApplyPatchSpec,
    options?: { abortSignal?: AbortSignal }
  ): Promise<TaskApplyGitPatchResult> {
    assert(spec.id.length > 0, "WorkflowTaskServiceAdapter.applyPatch: spec.id is required");
    assert(
      spec.sourceTaskId.length > 0,
      "WorkflowTaskServiceAdapter.applyPatch: sourceTaskId is required"
    );
    if ((await this.getProjectTrusted?.()) !== true) {
      throw new Error("applyPatch requires Project Trust");
    }
    const patchToolConfig = this.patchToolConfig;
    if (patchToolConfig == null) {
      throw new Error("WorkflowTaskServiceAdapter.applyPatch requires patch tool configuration");
    }

    await using _lock = await this.patchApplyMutex.acquire();
    // A turn's result shows its handle ID; the patch store keeps its patch under its target.
    const patchKey = await this.resolvePatchKey(spec.sourceTaskId);
    const apply = async (): Promise<TaskApplyGitPatchResult> => {
      const baseArgs: TaskApplyGitPatchArgs = {
        task_id: patchKey,
        ...(spec.projectPath != null ? { project_path: spec.projectPath } : {}),
        ...(spec.expectedHeadSha != null ? { expected_head_sha: spec.expectedHeadSha } : {}),
        three_way: spec.threeWay,
        force: spec.force,
      };
      const engineConfig = { ...patchToolConfig, trusted: true };
      const engineOptions = {
        abortSignal: options?.abortSignal,
        allowAlreadyApplied: true,
        allowedPathPrefixes: spec.allowedPathPrefixes,
      };
      const dryRun = await this.patchEngine.applyPatch(
        engineConfig,
        { ...baseArgs, dry_run: true },
        engineOptions
      );
      if (!dryRun.success) return { ...dryRun, taskId: spec.sourceTaskId };
      const applied = await this.patchEngine.applyPatch(
        engineConfig,
        { ...baseArgs, dry_run: false },
        engineOptions
      );
      return { ...applied, taskId: spec.sourceTaskId };
    };

    return this.taskService.withGitPatchArtifactOperationLock == null
      ? await apply()
      : await this.taskService.withGitPatchArtifactOperationLock(patchKey, apply);
  }

  /** The key the patch store keeps a step's patch under: a turn's is its target's. */
  private async resolvePatchKey(taskId: string): Promise<string> {
    return this.stepTurns == null ? taskId : await this.stepTurns.resolvePatchKey(taskId);
  }

  async interruptRun(options?: { onChildrenSettled?: () => Promise<void> }): Promise<void> {
    // Turns first, their targets' sub-agents included: onChildrenSettled runs once the run's
    // sub-agents' stops released too, after both.
    await this.stepTurns?.interruptRun();
    const childrenSettled = once(options?.onChildrenSettled);
    await this.taskService.terminateAllDescendantAgentTasks?.(this.parentWorkspaceId, {
      workflowRunId: this.workflowRunId,
      ...(options?.onChildrenSettled != null ? { onStopsReleased: childrenSettled } : {}),
    });
    // A run with no sub-agent of its own (each step on a turn) has no stop to release, and the
    // task service then skips the hook; its children are settled here all the same.
    await childrenSettled();
  }

  async onRunEnded(): Promise<void> {
    await this.taskService.markWorkflowRunEnded?.(this.workflowRunId);
  }

  async createAgentTasks(
    specs: WorkflowAgentSpec[],
    lifecycle?: {
      onTaskCreated?: (index: number, taskId: string) => Promise<void> | void;
      abortSignal?: AbortSignal;
      retires?: ReadonlyArray<TaskRetiresClaim | undefined>;
    }
  ): Promise<Array<{ taskId: string; status: "queued" | "starting" | "running" }>> {
    assert(specs.length > 0, "WorkflowTaskServiceAdapter.createAgentTasks: specs are required");
    const onTurns = this.attemptsRunOnTurns(specs, lifecycle?.retires);
    return onTurns.includes(true)
      ? await this.createAcrossPaths(specs, onTurns, lifecycle)
      : await this.createSubagentTasks(specs, lifecycle);
  }

  /**
   * Which attempts run on a turn. A replacement keeps the path of the attempt it retires (a wst_
   * task ID is a turn). A new attempt follows the experiment, read here and never on resume: a
   * resumed attempt is awaited by its journaled task ID.
   */
  private attemptsRunOnTurns(
    specs: WorkflowAgentSpec[],
    retires: ReadonlyArray<TaskRetiresClaim | undefined> | undefined
  ): boolean[] {
    const newAttemptsOnTurns = this.stepTurns?.newAttemptsRunOnTurns() === true;
    return specs.map((_spec, index) => {
      const retired = retires?.[index];
      return retired != null ? isWorkspaceTurnTaskId(retired.taskId) : newAttemptsOnTurns;
    });
  }

  /** A batch some of whose attempts run on turns: the sub-agents in one createMany, then the turns. */
  private async createAcrossPaths(
    specs: WorkflowAgentSpec[],
    onTurns: boolean[],
    lifecycle: AgentTaskLifecycle = {}
  ): Promise<CreatedAgentTask[]> {
    const created: CreatedAgentTask[] = [];
    const subagentIndexes = onTurns.flatMap((onTurn, index) => (onTurn ? [] : [index]));
    const subagents =
      subagentIndexes.length > 0
        ? await this.createSubagentTasks(
            subagentIndexes.map((index) => specs[index]),
            lifecycleForSubset(lifecycle, subagentIndexes)
          )
        : [];
    for (const [position, task] of subagents.entries()) created[subagentIndexes[position]] = task;
    for (const [index, spec] of specs.entries()) {
      if (onTurns[index]) created[index] = await this.createStepTurn(spec, index, lifecycle);
    }
    return created;
  }

  private async createStepTurn(
    spec: WorkflowAgentSpec,
    index: number,
    lifecycle: AgentTaskLifecycle
  ): Promise<CreatedAgentTask> {
    return await this.requireStepTurns().create(this.buildCreateArgs(spec), {
      retiredTaskId: lifecycle.retires?.[index]?.taskId,
      onReserved: (handleId) => lifecycle.onTaskCreated?.(index, handleId),
      abortSignal: lifecycle.abortSignal,
    });
  }

  private async createSubagentTasks(
    specs: WorkflowAgentSpec[],
    lifecycle: AgentTaskLifecycle | undefined
  ): Promise<CreatedAgentTask[]> {
    const replaces = lifecycle?.retires?.some((claim) => claim != null) === true;
    if (this.taskService.createMany == null) {
      // A replacement is published only by createMany's single-use commit: the one-by-one create()
      // fallback cannot consume a claim, so it must never publish one.
      assert(!replaces, "WorkflowTaskServiceAdapter: a replacement requires createMany");
      return await this.createSubagentsOneByOne(specs, lifecycle);
    }

    const createResult = await this.taskService.createMany(
      specs.map((spec) => this.buildCreateArgs(spec)),
      createManyOptions(lifecycle, replaces)
    );
    if (!createResult.success) {
      // Never surface the TaskService's failure text verbatim as an Error message: the runner
      // restarts started attempts on the exact "Task interrupted"/"Task not found" sentinels,
      // and a canceled or failed reservation must not be mistaken for a vanished child.
      throw new Error(`Workflow agent reservation failed: ${createResult.error}`);
    }
    if (createResult.data.length !== specs.length) {
      throw new Error("WorkflowTaskServiceAdapter.createAgentTasks: result length mismatch");
    }
    return createResult.data.map((result) => {
      assert(result.taskId.length > 0, "createAgentTasks: taskId is required");
      return { taskId: result.taskId, status: result.status };
    });
  }

  private async createSubagentsOneByOne(
    specs: WorkflowAgentSpec[],
    lifecycle: AgentTaskLifecycle | undefined
  ): Promise<CreatedAgentTask[]> {
    const created: CreatedAgentTask[] = [];
    for (const [index, spec] of specs.entries()) {
      // Single-task creation has no cancellable admission; the signal can only stop the
      // next reservation from starting.
      throwIfReservationCanceled(lifecycle?.abortSignal, spec.id);
      const createResult = await this.taskService.create(this.buildCreateArgs(spec));
      if (!createResult.success) {
        throw new Error(`Workflow agent reservation failed: ${createResult.error}`);
      }
      assert(createResult.data.taskId.length > 0, "createAgentTasks: taskId is required");
      await lifecycle?.onTaskCreated?.(index, createResult.data.taskId);
      created.push({ taskId: createResult.data.taskId, status: createResult.data.status });
    }
    return created;
  }

  private buildCreateArgs(
    spec: WorkflowAgentSpec
  ): Parameters<WorkflowTaskServiceLike["create"]>[0] {
    assert(spec.id.length > 0, "WorkflowTaskServiceAdapter: spec.id is required");
    assert(spec.prompt.length > 0, "WorkflowTaskServiceAdapter: spec.prompt is required");

    const workflowTask: {
      runId: string;
      stepId: string;
      workflowName?: string;
      outputSchema?: unknown;
    } = {
      runId: this.workflowRunId,
      stepId: spec.id,
    };
    if (this.workflowName !== undefined) {
      workflowTask.workflowName = this.workflowName;
    }
    if (spec.outputSchema !== undefined) {
      workflowTask.outputSchema = spec.outputSchema;
    }

    const agentId = spec.agentId ?? this.defaultAgentId;
    const modelString = spec.modelString ?? this.modelString;
    const thinkingLevel = spec.thinkingLevel ?? this.thinkingLevel;
    return {
      parentWorkspaceId: this.parentWorkspaceId,
      kind: "agent",
      agentId,
      prompt: spec.prompt,
      title: spec.title ?? spec.id,
      workflowTask,
      ...(spec.isolation !== undefined ? { isolation: spec.isolation } : {}),
      ...(modelString !== undefined ? { modelString } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      // Refusal policy must survive both the single-step and parallel
      // (createAgentTasks) paths: a verifier step marked onRefusal: "fail"
      // must fail honestly instead of silently continuing on a fallback model.
      ...(spec.onRefusal !== undefined ? { onRefusal: spec.onRefusal } : {}),
    };
  }

  async runAgent(
    spec: WorkflowAgentSpec,
    lifecycle?: { onTaskCreated?: (taskId: string) => Promise<void> | void },
    waitOptions?: WorkflowAgentWaitOptions
  ): Promise<WorkflowAgentResult> {
    assert(spec.id.length > 0, "WorkflowTaskServiceAdapter.runAgent: spec.id is required");
    assert(spec.prompt.length > 0, "WorkflowTaskServiceAdapter.runAgent: spec.prompt is required");

    throwIfReservationCanceled(waitOptions?.abortSignal, spec.id);
    const createResult = await this.taskService.create(this.buildCreateArgs(spec));
    if (!createResult.success) {
      throw new Error(createResult.error);
    }

    await lifecycle?.onTaskCreated?.(createResult.data.taskId);

    return await this.waitForAgentTask(createResult.data.taskId, spec, waitOptions);
  }

  async requestAgentFinalReportForTimeout(
    taskId: string,
    options: {
      workflowRunId: string;
      stepId: string;
      inputHash: string;
      finalizationToken: string;
      finalInstructions?: string;
    }
  ): Promise<"prompted" | "queued" | "already_reported" | "not_active"> {
    if (isWorkspaceTurnTaskId(taskId))
      return await this.requireStepTurns().requestFinalReport(taskId);
    assert(
      this.taskService.requestAgentFinalReportForTimeout != null,
      "WorkflowTaskServiceAdapter requires TaskService timeout finalization support"
    );
    return await this.taskService.requestAgentFinalReportForTimeout(taskId, options);
  }

  async failAgentTaskForHardTimeout(
    taskId: string,
    options: { workflowRunId: string; stepId: string; inputHash: string; reason: string }
  ): Promise<void> {
    if (isWorkspaceTurnTaskId(taskId))
      return await this.requireStepTurns().failForHardTimeout(taskId);
    assert(
      this.taskService.failAgentTaskForHardTimeout != null,
      "WorkflowTaskServiceAdapter requires TaskService hard timeout support"
    );
    await this.taskService.failAgentTaskForHardTimeout(taskId, options);
  }

  async waitForAgentTask(
    taskId: string,
    _spec: WorkflowAgentSpec,
    waitOptions?: WorkflowAgentWaitOptions
  ): Promise<WorkflowAgentResult> {
    if (isWorkspaceTurnTaskId(taskId)) {
      return await this.requireStepTurns().waitForResult(taskId, waitOptions);
    }
    const report = await this.taskService.waitForAgentReport(taskId, {
      ...(waitOptions?.abortSignal != null ? { abortSignal: waitOptions.abortSignal } : {}),
      ...(waitOptions?.timeoutMs != null ? { timeoutMs: waitOptions.timeoutMs } : {}),
      ...(waitOptions?.onExecutionStarted != null
        ? { onExecutionStarted: waitOptions.onExecutionStarted }
        : {}),
      requestingWorkspaceId: this.parentWorkspaceId,
      backgroundOnMessageQueued: waitOptions?.backgroundOnMessageQueued ?? true,
    });

    return toWorkflowAgentResult(taskId, report);
  }
}

function toWorkflowAgentResult(taskId: string, report: WorkflowTaskReport): WorkflowAgentResult {
  return {
    taskId,
    reportMarkdown: report.reportMarkdown,
    ...(report.title != null ? { title: report.title } : {}),
    ...(report.planFilePath !== undefined ? { planFilePath: report.planFilePath } : {}),
    ...(report.structuredOutput !== undefined ? { structuredOutput: report.structuredOutput } : {}),
  };
}

/** createMany's options for a batch: each reservation checkpoints, and replacements claim. */
function createManyOptions(lifecycle: AgentTaskLifecycle | undefined, replaces: boolean) {
  return {
    onTaskReserved: async (index: number, result: TaskCreateResult) => {
      assert(result.taskId.length > 0, "createAgentTasks: taskId is required");
      await lifecycle?.onTaskCreated?.(index, result.taskId);
    },
    ...(lifecycle?.abortSignal != null ? { abortSignal: lifecycle.abortSignal } : {}),
    ...(replaces ? { retires: lifecycle?.retires } : {}),
  };
}

function stepTurnsFor(options: WorkflowTaskServiceAdapterOptions): WorkflowStepTurns | undefined {
  const host = options.taskService.workflowStepTurnHost?.();
  return host != null
    ? new WorkflowStepTurns(host, options.parentWorkspaceId, options.workflowRunId)
    : undefined;
}

/** The lifecycle of the specs at `indexes` of a batch, as a batch of their own. */
function lifecycleForSubset(lifecycle: AgentTaskLifecycle, indexes: number[]): AgentTaskLifecycle {
  return {
    abortSignal: lifecycle.abortSignal,
    retires: indexes.map((index) => lifecycle.retires?.[index]),
    onTaskCreated: (position, taskId) => lifecycle.onTaskCreated?.(indexes[position], taskId),
  };
}

/** `callback` (if any) run at most once, however often the result is called. */
function once(callback: (() => Promise<void>) | undefined): () => Promise<void> {
  let ran: Promise<void> | undefined;
  return () => (ran ??= callback?.() ?? Promise.resolve());
}

function throwIfReservationCanceled(abortSignal: AbortSignal | undefined, stepId: string): void {
  if (abortSignal?.aborted === true) {
    throw new Error(`Workflow agent reservation canceled before creating ${stepId}`);
  }
}
