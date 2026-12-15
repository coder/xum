import { createHash } from "node:crypto";
import * as path from "node:path";

import { AGENT_REPORT_WAIT_DEFAULT_TIMEOUT_MS } from "@/constants/terminationTimeouts";
import type { TaskAttemptOutcome, TaskAttemptSettlement } from "@/common/types/tasks";
import type { ParsedThinkingInput } from "@/common/types/thinking";
import { getErrorMessage } from "@/common/utils/errors";
import type { Config } from "@/node/config";
import { log } from "@/node/services/log";
import { readSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import {
  isActiveWorkspaceTurnTaskStatus,
  WORKSPACE_TURN_DEFAULT_ERROR,
  WORKSPACE_TURN_EMPTY_REPORT_MARKDOWN,
  WORKSPACE_TURN_TASK_ID_PREFIX,
  WORKSPACE_TURN_WAIT_TIMEOUT_ERROR,
  type WorkspaceTurnTaskHandleRecord,
} from "@/node/services/taskHandleStore";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import { AgentReportWaitTimeoutError } from "@/node/services/taskWaiters";
import {
  WORKSPACE_TURN_HANDLE_EXISTS_ERROR,
  type WorkspaceTurnCreateArgs,
  type WorkspaceTurnManager,
  type WorkspaceTurnWaitResult,
} from "@/node/services/workspaceTurnManager";
import type { WorkflowAgentResult, WorkflowAgentWaitOptions } from "./WorkflowRunner";

/** What a workflow step's handle path drives in the turn manager. */
export type WorkflowStepTurnManager = Pick<
  WorkspaceTurnManager,
  | "createWorkspaceTurnWhenSlotFree"
  | "waitForWorkspaceTurnCreation"
  | "waitForWorkspaceTurn"
  | "getWorkspaceTurnSnapshot"
  | "interruptWorkspaceTurn"
  | "tombstoneWorkspaceTurn"
  | "listWorkspaceTurnTasks"
  | "resolveWorkspaceTurnPatchKey"
>;

/**
 * The turns a workflow step can run on: a workspace-turn handle (wst_) of the run's parent instead
 * of a sub-agent. TODO(PR 7): every step runs on one, and the experiment goes.
 */
export interface WorkflowStepTurnHost {
  turns: WorkflowStepTurnManager;
  /**
   * Whether a new attempt of a run of `ownerWorkspaceId` runs on a turn (experiment
   * workflow-steps-on-workspace-turns). A resumed or replaced attempt follows its journaled task
   * ID instead, so a flip never moves a started step.
   */
  stepsRunOnTurns(ownerWorkspaceId: string): boolean;
  /** The structured output the owner's report store keeps for a turn whose target owed one. */
  readTurnStructuredOutput(ownerWorkspaceId: string, handleId: string): Promise<unknown>;
  /** The workflow run whose step a turn's target runs (its row's workflowTask). */
  targetWorkflowRunId(targetWorkspaceId: string): string | undefined;
  /**
   * Stops the sub-agents a step's agent started in its target, its whole subtree, and resolves once
   * their stops released. The target has no parent, so stopping the run's parent's descendants
   * does not reach them.
   */
  stopTargetDescendants(targetWorkspaceId: string): Promise<void>;
  /** A fresh turn handle ID, which a step journals before its turn is created. */
  newHandleId(): string;
}

export function createWorkflowStepTurnHost(deps: {
  turns: WorkflowStepTurnManager;
  config: Pick<Config, "loadConfigOrDefault" | "sessionsDir" | "generateStableId">;
  stepsRunOnTurns: () => boolean;
  stopTargetDescendants: WorkflowStepTurnHost["stopTargetDescendants"];
}): WorkflowStepTurnHost {
  return {
    turns: deps.turns,
    stepsRunOnTurns: (ownerWorkspaceId) =>
      deps.stepsRunOnTurns() &&
      ownerTakesStepTurns(findWorkspaceEntry(deps.config.loadConfigOrDefault(), ownerWorkspaceId)),
    stopTargetDescendants: deps.stopTargetDescendants,
    newHandleId: () => `${WORKSPACE_TURN_TASK_ID_PREFIX}${deps.config.generateStableId()}`,
    readTurnStructuredOutput: async (ownerWorkspaceId, handleId) => {
      const sessionDir = path.join(deps.config.sessionsDir, ownerWorkspaceId);
      return (await readSubagentReportArtifact(sessionDir, handleId))?.structuredOutput;
    },
    targetWorkflowRunId: (targetWorkspaceId) =>
      findWorkspaceEntry(deps.config.loadConfigOrDefault(), targetWorkspaceId)?.workspace
        .workflowTask?.runId,
  };
}

/**
 * Whether an owner's steps can run on turns as on sub-agents. A scratch owner's sub-agent shares
 * the owner's scratch folder, where its turn would get a new empty scratch chat, and a
 * multi-project owner's sub-agent forks every project, where a turn is refused. Both stay on
 * sub-agents until PR 7.
 */
function ownerTakesStepTurns(owner: ReturnType<typeof findWorkspaceEntry>): boolean {
  if (owner == null) return false;
  return owner.workspace.kind !== "scratch" && (owner.workspace.projects?.length ?? 0) <= 1;
}

/**
 * The handle ID of the turn that replaces turn `priorHandleId`. It is fixed by the prior ID, and
 * the turn manager takes a caller-chosen ID once, so two runners that retire one attempt create
 * one replacement: the ID is the replacement's single-use claim.
 */
export function replacementHandleId(priorHandleId: string): string {
  const digest = createHash("sha256").update(priorHandleId).digest("hex").slice(0, 20);
  return `${WORKSPACE_TURN_TASK_ID_PREFIX}r${digest}`;
}

/** One step attempt's turn (the fields of WorkflowTaskServiceAdapter's create args it reads). */
export interface WorkflowStepTurnArgs {
  agentId: string;
  prompt: string;
  title: string;
  workflowTask: NonNullable<WorkspaceTurnCreateArgs["workflowTask"]>;
  modelString?: string;
  thinkingLevel?: ParsedThinkingInput;
  isolation?: "fork" | "none";
  onRefusal?: "fail" | "fallback";
}

/**
 * A step turn this process is creating. Its ID is journaled first, and the creation (the slot
 * wait, the target, the prompt) runs on while the runner awaits the steps it started.
 */
interface StepTurnCreation {
  /** The creation's refusal once it settled, or undefined when the turn exists. */
  readonly refusal: Promise<string | undefined>;
  readonly stop: AbortController;
  pending: boolean;
}

/**
 * The handle path of one workflow run's steps (WorkflowTaskServiceAdapter). Each attempt is a turn
 * of the run's parent in a new disposable workspace, and its record answers the runner's attempt
 * reads as a sub-agent's row and report do.
 */
export class WorkflowStepTurns {
  private readonly creations = new Map<string, StepTurnCreation>();

  constructor(
    private readonly host: WorkflowStepTurnHost,
    private readonly ownerWorkspaceId: string,
    private readonly workflowRunId: string
  ) {}

  newAttemptsRunOnTurns(): boolean {
    return this.host.stepsRunOnTurns(this.ownerWorkspaceId);
  }

  /**
   * Starts one attempt's turn and returns its handle once `onReserved` journaled it, queued: the
   * turn waits for a parallel slot as a queued sub-agent does, without holding up the steps the
   * runner already started. A replacement of turn `retiredTaskId` takes its replacement ID.
   */
  async create(
    args: WorkflowStepTurnArgs,
    options: {
      retiredTaskId?: string;
      onReserved: (handleId: string) => Promise<void> | void;
      abortSignal?: AbortSignal;
    }
  ): Promise<{ taskId: string; status: "queued" }> {
    const retired = options.retiredTaskId;
    const handleId = retired != null ? replacementHandleId(retired) : this.host.newHandleId();
    await options.onReserved(handleId);
    const stop = new AbortController();
    const signal =
      options.abortSignal != null
        ? AbortSignal.any([options.abortSignal, stop.signal])
        : stop.signal;
    const creation: StepTurnCreation = {
      stop,
      pending: true,
      refusal: this.createTurn(handleId, args, { replaces: retired != null, signal }).finally(
        () => {
          creation.pending = false;
        }
      ),
    };
    this.creations.set(handleId, creation);
    return { taskId: handleId, status: "queued" };
  }

  /**
   * Creates a step's turn under its journaled ID: the refusal, or undefined once the turn exists.
   * A replacement ID already taken is the same replacement another runner made, so it is that
   * turn; a tombstoned one is refused. A stop that came while the turn was being created found
   * no turn to stop, so the creation stops it.
   */
  private async createTurn(
    handleId: string,
    args: WorkflowStepTurnArgs,
    options: { replaces: boolean; signal: AbortSignal }
  ): Promise<string | undefined> {
    try {
      const created = await this.host.turns.createWorkspaceTurnWhenSlotFree({
        ownerWorkspaceId: this.ownerWorkspaceId,
        prompt: args.prompt,
        title: args.title,
        agentId: args.agentId,
        modelString: args.modelString,
        thinkingLevel: args.thinkingLevel,
        workflowTask: args.workflowTask,
        onRefusal: args.onRefusal,
        // "fork" and omitted both give the turn's new workspace its own checkout.
        ...(args.isolation === "none" ? { isolation: "none" as const } : {}),
        workspace: { mode: "new", disposable: true },
        handleId,
        abortSignal: options.signal,
      });
      if (!created.success) {
        const sameReplacement =
          options.replaces && created.error === WORKSPACE_TURN_HANDLE_EXISTS_ERROR;
        return sameReplacement ? undefined : created.error;
      }
      if (options.signal.aborted) await this.interrupt(handleId);
      return undefined;
    } catch (error: unknown) {
      return getErrorMessage(error);
    }
  }

  /** The attempt's outcome, read from its record as readAttemptOutcome reads a sub-agent's. */
  async readOutcome(handleId: string): Promise<TaskAttemptOutcome<WorkflowAgentResult>> {
    // A turn this process is still creating has no record yet and is not gone: the runner must
    // not tombstone it.
    if (this.creations.get(handleId)?.pending === true) {
      return { kind: "live", executionId: handleId };
    }
    const record = await this.readTurn(handleId);
    if (record == null) {
      return {
        kind: "indeterminate",
        reason: `workspace turn ${handleId} has no record`,
        code: "no-record",
      };
    }
    return await this.recordedOutcome(record);
  }

  private async recordedOutcome(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<TaskAttemptOutcome<WorkflowAgentResult>> {
    switch (record.status) {
      case "completed":
        return { kind: "reported", report: await this.resultOf(record) };
      case "interrupted":
        return { kind: "terminal-no-report", attemptId: record.handleId };
      case "error":
        return {
          kind: "terminal-no-report",
          attemptId: record.handleId,
          failure: { errorMessage: record.error ?? WORKSPACE_TURN_DEFAULT_ERROR },
        };
      default:
        return { kind: "live", executionId: record.handleId };
    }
  }

  /** A bounded wait for the turn to settle, then its outcome; the bound running out is `timeout`. */
  async waitForSettlement(
    handleId: string,
    options: { abortSignal?: AbortSignal; timeoutMs: number }
  ): Promise<TaskAttemptSettlement<WorkflowAgentResult>> {
    try {
      await this.host.turns.waitForWorkspaceTurn(handleId, {
        ...this.waitScope(),
        timeoutMs: options.timeoutMs,
        // A settlement wait only observes; a queued user message must not background it.
        backgroundOnMessageQueued: false,
        ...(options.abortSignal != null ? { abortSignal: options.abortSignal } : {}),
      });
    } catch (error: unknown) {
      if (isTurnWaitTimeout(error)) return { kind: "timeout" };
      if (options.abortSignal?.aborted === true) throw error;
      // Any other rejection is a turn that ended (interrupted, failed or gone): its record says how.
    }
    return await this.readOutcome(handleId);
  }

  /**
   * Waits for the attempt's result as waitForAgentReport waits for a sub-agent's: its bound running
   * out is the runner's soft timeout, and an interrupted or vanished turn rejects with the runner's
   * restart sentinels, so the step is replaced as a sub-agent's would be.
   */
  async waitForResult(
    handleId: string,
    waitOptions?: WorkflowAgentWaitOptions
  ): Promise<WorkflowAgentResult> {
    // The turn runs once created (its target is new, its slot claimed first), and the wait's
    // bound starts then, as a queued sub-agent's wait arms its timer once the sub-agent runs.
    await this.created(handleId, waitOptions?.backgroundOnMessageQueued ?? true);
    await waitOptions?.onExecutionStarted?.();
    let report: WorkspaceTurnWaitResult;
    try {
      report = await this.host.turns.waitForWorkspaceTurn(handleId, {
        ...this.waitScope(),
        ...turnWaitBounds(waitOptions),
      });
    } catch (error: unknown) {
      throw await this.waitFailure(handleId, error, waitOptions?.abortSignal);
    }
    return await this.resultOf({ ...report, handleId });
  }

  /** Retires an ended turn: its replacement ID is the claim's nonce (see replacementHandleId). */
  async claimRetired(
    handleId: string,
    attemptId: string
  ): Promise<{ success: true; nonce: string } | { success: false; error: string }> {
    const status = (await this.readTurn(handleId))?.status;
    if (status !== "interrupted" && status !== "error") {
      return { success: false, error: `workspace turn ${handleId} has not ended` };
    }
    if (attemptId !== handleId) {
      return { success: false, error: `attempt ${attemptId} is not workspace turn ${handleId}` };
    }
    return { success: true, nonce: replacementHandleId(handleId) };
  }

  async tombstone(
    handleId: string
  ): Promise<{ success: true } | { success: false; error: string }> {
    const tombstoned = await this.host.turns.tombstoneWorkspaceTurn(
      this.ownerWorkspaceId,
      handleId
    );
    return tombstoned.success ? { success: true } : { success: false, error: tombstoned.error };
  }

  /**
   * A soft timeout's finalization request. A turn takes no finalization prompt (PR 7), so a live
   * one runs out its grace period and is then interrupted.
   */
  async requestFinalReport(handleId: string): Promise<"already_reported" | "not_active"> {
    const status = (await this.readTurn(handleId))?.status;
    return status === "completed" ? "already_reported" : "not_active";
  }

  /**
   * A hard timeout stops the step as a sub-agent step's stops its subtree: its target's
   * sub-agents first, then its turn. A turn that already reported keeps its report.
   */
  async failForHardTimeout(handleId: string): Promise<void> {
    const record = await this.readTurn(handleId);
    if (record == null || record.status === "completed") return;
    await this.host.stopTargetDescendants(record.workspaceId);
    await this.interrupt(handleId);
  }

  /**
   * Stops what this run's steps on turns run. A creation still waiting for its slot is refused,
   * and one past it is awaited (it stops the turn it made). Then each step target's sub-agents
   * stop, leaves first as a sub-agent step's subtree stops, then the step's turn while it is
   * active. A target whose turn ended can still have sub-agents running, so every target of the
   * run with a row is visited; reading the run from the row comes first, before an interrupt can
   * remove a disposable target.
   */
  async interruptRun(): Promise<void> {
    const creations = [...this.creations.values()];
    for (const creation of creations) creation.stop.abort();
    await Promise.all(creations.map((creation) => creation.refusal));
    const records = await this.host.turns.listWorkspaceTurnTasks(this.ownerWorkspaceId);
    const steps = records.filter(
      (record) => this.host.targetWorkflowRunId(record.workspaceId) === this.workflowRunId
    );
    for (const record of steps) {
      await this.host.stopTargetDescendants(record.workspaceId);
      if (isActiveWorkspaceTurnTaskStatus(record.status)) await this.interrupt(record.handleId);
    }
  }

  /** The key the owner's patch store keeps a step's patch under: a turn's is its target's. */
  async resolvePatchKey(taskId: string): Promise<string> {
    return await this.host.turns.resolveWorkspaceTurnPatchKey(this.ownerWorkspaceId, taskId);
  }

  private async interrupt(handleId: string): Promise<void> {
    const interrupted = await this.host.turns.interruptWorkspaceTurn(
      this.ownerWorkspaceId,
      handleId
    );
    if (!interrupted.success) {
      log.warn("[workflow-step-turns] Could not interrupt a step's workspace turn", {
        handleId,
        error: interrupted.error,
      });
    }
  }

  /**
   * Settles once this process's creation of the turn, if any, has; a refused one fails the step.
   * While it is pending, the wait is the owner's backgroundable foreground wait, as a queued
   * sub-agent's is.
   */
  private async created(handleId: string, backgroundOnMessageQueued: boolean): Promise<void> {
    const creation = this.creations.get(handleId);
    if (creation == null) return;
    const refusal = creation.pending
      ? await this.host.turns.waitForWorkspaceTurnCreation(handleId, creation.refusal, {
          requestingWorkspaceId: this.ownerWorkspaceId,
          backgroundOnMessageQueued,
        })
      : await creation.refusal;
    if (refusal != null) throw new Error(`Workflow agent reservation failed: ${refusal}`);
  }

  private async readTurn(handleId: string): Promise<WorkspaceTurnTaskHandleRecord | null> {
    return await this.host.turns.getWorkspaceTurnSnapshot(this.ownerWorkspaceId, handleId);
  }

  /** The owner waits, as a run's parent waits for its sub-agents. */
  private waitScope(): { requestingWorkspaceId: string; ownerWorkspaceId: string } {
    return {
      requestingWorkspaceId: this.ownerWorkspaceId,
      ownerWorkspaceId: this.ownerWorkspaceId,
    };
  }

  private async resultOf(turn: {
    handleId: string;
    reportMarkdown?: string;
    title?: string;
  }): Promise<WorkflowAgentResult> {
    const structuredOutput = await this.host.readTurnStructuredOutput(
      this.ownerWorkspaceId,
      turn.handleId
    );
    return {
      taskId: turn.handleId,
      reportMarkdown: turn.reportMarkdown ?? WORKSPACE_TURN_EMPTY_REPORT_MARKDOWN,
      ...(turn.title != null ? { title: turn.title } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    };
  }

  /** The error a step's wait rejects with, in the names WorkflowRunner reads (see waitForResult). */
  private async waitFailure(
    handleId: string,
    error: unknown,
    abortSignal: AbortSignal | undefined
  ): Promise<unknown> {
    if (isTurnWaitTimeout(error)) return new AgentReportWaitTimeoutError();
    if (abortSignal?.aborted === true) return error;
    const record = await this.readTurn(handleId);
    if (record == null) return new Error("Task not found");
    return record.status === "interrupted" ? new Error("Task interrupted") : error;
  }
}

/** A step's wait bounds; with no bound of its own it lasts as long as a sub-agent's wait. */
function turnWaitBounds(waitOptions: WorkflowAgentWaitOptions | undefined): {
  timeoutMs: number;
  abortSignal?: AbortSignal;
  backgroundOnMessageQueued: boolean;
} {
  return {
    backgroundOnMessageQueued: waitOptions?.backgroundOnMessageQueued ?? true,
    timeoutMs: waitOptions?.timeoutMs ?? AGENT_REPORT_WAIT_DEFAULT_TIMEOUT_MS,
    ...(waitOptions?.abortSignal != null ? { abortSignal: waitOptions.abortSignal } : {}),
  };
}

function isTurnWaitTimeout(error: unknown): boolean {
  return getErrorMessage(error) === WORKSPACE_TURN_WAIT_TIMEOUT_ERROR;
}
