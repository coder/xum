import * as crypto from "node:crypto";
import * as path from "node:path";

import {
  isTerminalWorkflowRunStatus,
  WORKFLOW_BACKGROUND_CONTINUATION_STATUSES,
  type WorkflowScriptDescriptor,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowRunStreamEvent,
} from "@/common/types/workflow";
import type { BackgroundWorkAttentionPolicy } from "@/common/types/backgroundWorkAttention";
import type { SendMessageOptions } from "@/common/orpc/types";
import {
  appendSubProjectRelativePath,
  createRuntimeForWorkspace,
  resolveWorkspaceRootPath,
} from "@/node/runtime/runtimeHelpers";
import type { Config } from "@/node/config";
import type { AIService } from "@/node/services/aiService";
import type { EvaluationService } from "@/node/services/evaluation/evaluationService";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type { InitStateManager } from "@/node/services/initStateManager";
import { resolveSkillStorageContext } from "@/node/services/agentSkills/skillStorageContext";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceService } from "@/node/services/workspaceService";
import { sendWorkflowRunTerminalContinuation } from "@/node/services/workflowContinuation";
import { isProjectTrusted, isWorkspaceProjectTrusted } from "@/node/utils/projectTrust";
import { getSelfIdentity, judgeHolder } from "@/node/utils/concurrency/processLiveness";
import assert from "@/common/utils/assert";
import { getErrorMessage } from "@/common/utils/errors";
import { getWorkflowCheckpointRetryEligibility } from "@/common/utils/workflowRetryEligibility";
import type { HistoryService } from "@/node/services/historyService";
import { log } from "@/node/services/log";
import { lazyFileToolSandboxGate } from "@/node/services/agentSandbox/fileToolSandbox";
import type { IJSRuntimeFactory } from "@/node/services/ptc/runtime";
import { WORKFLOW_RUN_TASK_ID_PREFIX } from "@/node/services/tools/taskId";
import {
  WorkflowRunStore,
  getWorkflowRunStatusesForOwners,
  listActiveWorkflowRunsForOwners,
  type WorkflowRunScriptReplacement,
  type WorkflowRunStarterRecord,
  type WorkflowRunStatusSnapshot,
} from "./WorkflowRunStore";
import { workflowRunStreamHub } from "./workflowRunStreamHub";
import { asyncIterableFromSubscription } from "@/common/utils/asyncEventIterator";
import {
  WorkflowRunBackgroundedError,
  WorkflowRunner,
  WorkflowRunnerLeaseHold,
  isWorkflowRunAlreadyActiveError,
  type WorkflowNestedWorkflowSpec,
  type WorkflowRunnerClock,
  type WorkflowRunnerRunOptions,
  type WorkflowTaskAdapter,
} from "./WorkflowRunner";
import { deriveChildWorkflowRunId, MAX_NESTED_WORKFLOW_DEPTH } from "./nestedWorkflowRuns";
import {
  acquireWorkflowArchiveAdmission,
  registerInProcessWorkflowRun,
  type WorkflowArchiveAdmissionGuard,
} from "./workflowArchiveAdmission";
import { normalizeWorkflowArgsForSource } from "./workflowArgs";
import { parseDeclaredPhasesFromSource } from "./workflowMetadata";
import { hydrateWorkflowRunPhaseManifest } from "./workflowPhaseManifest";
import { discoverWorkflowScripts } from "./workflowScriptDiscovery";
import { parseWorkflowDescription, parseWorkflowName } from "./workflowDescription";
import {
  assertStoredPluginWorkflowReviewed,
  resolveWorkflowScript,
  type ResolvedWorkflowScript,
} from "./workflowScriptResolver";
import {
  createProductionWorkflowTaskAdapter,
  DEFAULT_WORKFLOW_AGENT_ID,
} from "./WorkflowTaskServiceAdapter";
import { WorkflowEvaluationAdapter } from "./WorkflowEvaluationAdapter";
import type { WorkflowEvaluationPort } from "./workflowEvaluationStep";

export interface WorkflowBackgroundRunTerminalEvent {
  runId: string;
  status: WorkflowRunStatus;
  result: unknown;
  run: WorkflowRunRecord;
}

export interface WorkflowRunStatusChangedEvent {
  workspaceId: string;
  runId: string;
  status: WorkflowRunStatus;
}

export interface WorkflowServiceOptions {
  runStore: WorkflowRunStore;
  /** The owning WorkspaceService's archive gate; start/resume/retry admissions consult it. */
  archiveAdmission: WorkflowArchiveAdmissionGuard;
  runtimeFactory: IJSRuntimeFactory;
  taskAdapter?: WorkflowTaskAdapter;
  /** workflowName is the human-readable display name, used to label spawned tasks. */
  taskAdapterFactory?: (runId: string, workflowName?: string) => WorkflowTaskAdapter;
  /**
   * Shared by every run (including nested ones) of this service; the adapter
   * holds no run state. Absent ⇒ `evaluate()` fails closed as
   * `unsupported/runtime-unavailable`.
   */
  evaluationAdapter?: WorkflowEvaluationPort;
  resolveWorkflowScript?: (scriptPath: string) => Promise<ResolvedWorkflowScript>;
  /**
   * The consent gate for a stored plugin or skill run (#6629, #6777,
   * `assertStoredPluginWorkflowReviewed`): resume admission checks the snapshotted source with it.
   * Absent ⇒ plugin and non-built-in skill runs never resume.
   */
  assertStoredPluginWorkflowReviewed?: (stored: {
    scriptPath: string;
    source: string;
    scope: "project" | "global";
    /** skill:// runs: where the skill came from; absent on legacy records (#6826). */
    skillPluginName?: string | null;
  }) => Promise<void>;
  onBackgroundRunTerminal?: (event: WorkflowBackgroundRunTerminalEvent) => Promise<void> | void;
  onRunStatusChanged?: (event: WorkflowRunStatusChangedEvent) => Promise<void> | void;
  /** When true, background terminal notifications also fire for interrupted runs. */
  notifyInterruptedBackgroundRunTerminal?: boolean;
  generateRunId?: () => string;
  // Delayed crash-recovery retries must use current trust, not the value captured when scheduled.
  getCurrentProjectTrusted?: () => boolean | Promise<boolean>;
  /** Stable prefix; WorkflowService appends run identity and a nonce for each lease owner. */
  runnerId: string;
  clock?: WorkflowRunnerClock;
}

export interface WorkflowRunCreatedEvent {
  runId: string;
  status: "pending";
  result: null;
  run: WorkflowRunRecord;
}

export interface WorkflowBackgroundRunCreatedEvent {
  runId: string;
  status: "running";
  result: null;
  run: WorkflowRunRecord;
}

export interface StartWorkflowInput {
  script: ResolvedWorkflowScript;
  workspaceId: string;
  projectTrusted: boolean;
  args: unknown;
  /** Server-resolved invocation context; applied only to schema-declared args that callers omit. */
  defaultArgs?: Record<string, unknown>;
  /** Called after the durable run record exists but before the foreground runner can block. */
  onRunCreated?: (event: WorkflowRunCreatedEvent) => Promise<void> | void;
  onBackgroundRunCreated?: (event: WorkflowBackgroundRunCreatedEvent) => Promise<void> | void;
  abortSignal?: AbortSignal;
  backgroundOnMessageQueued?: boolean;
  /**
   * Background runs persist "notify_on_terminal" so the owner's stream-end does not force a
   * task_await; foreground/default runs omit this (blocking). Terminal wake-up for background runs
   * is handled by AIService.onBackgroundRunTerminal.
   */
  attentionPolicy?: BackgroundWorkAttentionPolicy;
}

export type ForegroundWorkflowOptions = Pick<
  StartWorkflowInput,
  "abortSignal" | "backgroundOnMessageQueued" | "attentionPolicy"
>;

export interface ResumeWorkflowRunInput {
  workspaceId: string;
  runId: string;
  projectTrusted: boolean;
  /** A corrected script the run continues from in place of its stored one. */
  script?: ResolvedWorkflowScript;
}

type WorkflowResumeRunnerOptions = Pick<
  WorkflowRunnerRunOptions,
  "allowResumeFromInterrupted" | "allowRetryFromFailedCheckpoint" | "replaceScript"
>;

export interface StartNamedWorkflowResult {
  runId: string;
  status: WorkflowRunStatus;
  result: unknown;
}

// oRPC creates a WorkflowService per request, so workflow lifecycle state that spans requests
// needs process-wide registries.
/** Retries of a failed-start cleanup write that itself failed (interruptRunLeftPendingByFailedStart). */
const FAILED_START_CLEANUP_RETRIES = 3;
const pendingCrashResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activeWorkflowInterruptStatusWrites = new Map<string, Promise<void>>();
/** The whole in-flight interrupt of a run (interruptRunTree), for a concurrent one to join. */
const activeWorkflowInterrupts = new Map<string, Promise<WorkflowRunRecord>>();
const activeWorkflowRunnerAbortControllers = new Map<string, AbortController>();
/**
 * This process's runners that hold a run's lease, top-level and nested (`parentRunId`), so an
 * interrupt can keep every lease of the run tree (see interruptRunTree).
 */
const activeWorkflowRunnerLeaseHolds = new Map<
  string,
  { leaseHold: WorkflowRunnerLeaseHold; parentRunId?: string }
>();

function registerWorkflowRunnerLeaseHold(
  runId: string,
  leaseHold: WorkflowRunnerLeaseHold,
  parentRunId?: string
): () => void {
  const entry = { leaseHold, ...(parentRunId != null ? { parentRunId } : {}) };
  activeWorkflowRunnerLeaseHolds.set(runId, entry);
  return () => {
    if (activeWorkflowRunnerLeaseHolds.get(runId) === entry) {
      activeWorkflowRunnerLeaseHolds.delete(runId);
    }
  };
}

/** The starter record names this process (same pid, and no evidence of another incarnation). */
function isThisProcessIncarnation(starter: WorkflowRunStarterRecord): boolean {
  if (starter.pid !== process.pid) {
    return false;
  }
  const self = getSelfIdentity();
  const differs = (a: string | null, b: string | null) => a !== null && b !== null && a !== b;
  return (
    !differs(starter.identity.birth, self.birth) &&
    !differs(starter.identity.bootId, self.bootId) &&
    !differs(starter.identity.pidNs, self.pidNs)
  );
}

/**
 * The source kind of a stored run. A record from before `sourceKind` existed omits it (the schema
 * accepts that shape), so its script path decides: a legacy `plugin://` or `skill://` run must
 * still pass resume admission (#6777).
 */
function storedRunSourceKind(
  sourceKind: WorkflowRunRecord["workflow"]["sourceKind"],
  scriptPath: string | undefined
): WorkflowRunRecord["workflow"]["sourceKind"] {
  if (sourceKind !== undefined) return sourceKind;
  if (scriptPath?.startsWith("plugin://")) return "plugin";
  if (scriptPath?.startsWith("skill://")) return "skill";
  return undefined;
}

export class WorkflowService {
  private readonly runStore: WorkflowRunStore;
  private readonly runtimeFactory: IJSRuntimeFactory;
  private readonly taskAdapter?: WorkflowTaskAdapter;
  private readonly taskAdapterFactory?: (
    runId: string,
    workflowName?: string
  ) => WorkflowTaskAdapter;
  private readonly evaluationAdapter?: WorkflowEvaluationPort;
  private readonly resolveWorkflowScript?: (scriptPath: string) => Promise<ResolvedWorkflowScript>;
  private readonly assertStoredPluginWorkflowReviewed?: WorkflowServiceOptions["assertStoredPluginWorkflowReviewed"];
  private readonly onBackgroundRunTerminal?: (
    event: WorkflowBackgroundRunTerminalEvent
  ) => Promise<void> | void;
  private readonly onRunStatusChanged?: (
    event: WorkflowRunStatusChangedEvent
  ) => Promise<void> | void;
  private readonly notifyInterruptedBackgroundRunTerminal: boolean;
  private readonly generateRunId: () => string;
  private readonly getCurrentProjectTrusted?: () => boolean | Promise<boolean>;
  private readonly runnerId: string;
  private readonly clock?: WorkflowRunnerClock;
  private readonly archiveAdmission: WorkflowArchiveAdmissionGuard;

  private readonly backgroundRuns = new Set<Promise<void>>();

  constructor(options: WorkflowServiceOptions) {
    assert(options.runnerId.length > 0, "WorkflowService: runnerId is required");
    this.runStore = options.runStore;
    this.runtimeFactory = options.runtimeFactory;
    assert(
      options.taskAdapter != null || options.taskAdapterFactory != null,
      "WorkflowService: taskAdapter or taskAdapterFactory is required"
    );
    this.taskAdapter = options.taskAdapter;
    this.taskAdapterFactory = options.taskAdapterFactory;
    this.evaluationAdapter = options.evaluationAdapter;
    this.resolveWorkflowScript = options.resolveWorkflowScript;
    this.assertStoredPluginWorkflowReviewed = options.assertStoredPluginWorkflowReviewed;
    this.onBackgroundRunTerminal = options.onBackgroundRunTerminal;
    this.onRunStatusChanged = options.onRunStatusChanged;
    this.notifyInterruptedBackgroundRunTerminal =
      options.notifyInterruptedBackgroundRunTerminal === true;
    this.generateRunId = options.generateRunId ?? generateWorkflowRunId;
    this.getCurrentProjectTrusted = options.getCurrentProjectTrusted;
    this.runnerId = options.runnerId;
    this.clock = options.clock;
    this.archiveAdmission = options.archiveAdmission;
  }

  async listRuns(input: { workspaceId: string }): Promise<WorkflowRunRecord[]> {
    assert(input.workspaceId.length > 0, "WorkflowService.listRuns: workspaceId is required");
    const snapshots = await this.runStore.listRunStatusSnapshots();
    const runs = await Promise.all(
      snapshots
        .filter(
          (snapshot) =>
            snapshot.workspaceId === input.workspaceId && snapshot.parentWorkflow == null
        )
        .map(async (snapshot): Promise<WorkflowRunRecord | null> => {
          try {
            const run = await this.runStore.getRun(snapshot.id);
            return run.workspaceId === input.workspaceId && run.parentWorkflow == null ? run : null;
          } catch (error) {
            log.warn(
              `Skipping unreadable workflow run '${snapshot.id}': ${getErrorMessage(error)}`
            );
            return null;
          }
        })
    );
    return runs
      .filter((run): run is WorkflowRunRecord => run != null)
      .map(hydrateWorkflowRunPhaseManifest);
  }

  async resumeCrashedRuns(input: {
    workspaceId: string;
    projectTrusted: boolean;
  }): Promise<string[]> {
    assert(
      input.workspaceId.length > 0,
      "WorkflowService.resumeCrashedRuns: workspaceId is required"
    );
    const runs = await this.listRuns({ workspaceId: input.workspaceId });
    // Pending runs are candidates too: resumeCrashRecoveredRun adopts one only when its starter
    // is provably gone (getCrashRecoverableRun).
    const resumable = runs.filter(
      (run) => run.status === "running" || run.status === "backgrounded" || run.status === "pending"
    );
    const resumedRunIds: string[] = [];
    for (const run of resumable) {
      if (
        await this.resumeCrashRecoveredRun({
          runId: run.id,
          projectTrusted: input.projectTrusted,
          failureMessage: "Auto-resumed workflow run failed:",
        })
      ) {
        resumedRunIds.push(run.id);
      }
    }
    return resumedRunIds;
  }

  async getRun(input: { workspaceId: string; runId: string }): Promise<WorkflowRunRecord | null> {
    assert(input.workspaceId.length > 0, "WorkflowService.getRun: workspaceId is required");
    assert(input.runId.length > 0, "WorkflowService.getRun: runId is required");
    try {
      const run = await this.runStore.getRun(input.runId);
      // Hydrate here, not only in the oRPC wrappers: workflow_run/workflow_resume
      // embed this record in persisted tool output, and a reloaded terminal card
      // renders that snapshot without any live fetch.
      return run.workspaceId === input.workspaceId ? hydrateWorkflowRunPhaseManifest(run) : null;
    } catch {
      return null;
    }
  }

  private async notifyRunStatusChanged(
    run: WorkflowRunStatusSnapshot,
    status: WorkflowRunStatus = run.status
  ): Promise<void> {
    if (this.onRunStatusChanged == null || run.parentWorkflow != null) {
      return;
    }
    try {
      await this.onRunStatusChanged({ workspaceId: run.workspaceId, runId: run.id, status });
    } catch (error) {
      log.error("Workflow run activity notification failed:", error);
    }
  }

  private async notifyLatestRunStatus(runId: string): Promise<void> {
    if (this.onRunStatusChanged == null) {
      return;
    }
    try {
      await this.notifyRunStatusChanged(await this.runStore.getRunStatusSnapshot(runId));
    } catch (error) {
      log.error("Failed to load workflow run for activity notification:", error);
    }
  }

  async interruptRun(input: { workspaceId: string; runId: string }): Promise<WorkflowRunRecord> {
    const run = await this.requireRunForWorkspace(input);
    if (run.status === "failed") {
      // A failed run keeps its running children for a resume (workflowRunKeepsChildTasks) and has
      // no runner to abort, so the Stop is the end of those children. Its status stays failed:
      // workflow_resume can still continue it from its finished steps.
      await (this.taskAdapterFactory?.(input.runId) ?? this.requireTaskAdapter()).interruptRun?.();
      return run;
    }
    return await this.interruptRunTree(input, new Set(), false);
  }

  /**
   * The durable "interrupted" status ends the run for every recovery path, so children it has not
   * stopped yet are stranded if the backend dies first. The restart's startup prepass then
   * interrupts them without a settlement receipt (it cannot prove their attempts' process is gone),
   * and resuming the run classifies them indeterminate forever. So when this process's active
   * runner holds the lease (holdActiveRunnerLeases, or `heldRunIds` from the caller that took the
   * holds), stop the children first, while they are still this process's own attempts and settle
   * with receipts, then the nested workflow runs the same way, and write "interrupted" last. The
   * held leases fence other runners meanwhile; a crash in between leaves a running run whose
   * children ended with receipts, which crash recovery replaces. Without a hold (no runner here, or
   * it is already exiting) keep the old order: "interrupted" first is then the only fence.
   * `onStatusWritten` fires right after this run's status write, before the best-effort cleanup
   * that follows it.
   */
  private async interruptRunTree(
    input: { workspaceId: string; runId: string },
    visitedRunIds: Set<string>,
    skipTerminalRun: boolean,
    heldRunIds: ReadonlySet<string> = new Set(),
    onStatusWritten?: () => void
  ): Promise<WorkflowRunRecord> {
    const run = await this.requireRunForWorkspace(input);
    if (visitedRunIds.has(input.runId)) {
      return run;
    }
    visitedRunIds.add(input.runId);
    if (skipTerminalRun && isTerminalWorkflowRunStatus(run.status)) {
      return run;
    }
    // Another interrupt of this run is in flight here (it may still be stopping the children
    // while the run reads running): join it instead of racing it with a second status write.
    // Its status latch first, so a parent's status write does not wait on this run's cleanup
    // tail (see interruptChildWorkflowRuns); then its whole result, so its failure and its wait
    // for the held leases' release reach this caller too.
    const inFlight = activeWorkflowInterrupts.get(input.runId);
    if (inFlight != null) {
      await activeWorkflowInterruptStatusWrites.get(input.runId);
      onStatusWritten?.();
      return await inFlight;
    }
    assertWorkflowRunCanTransition(run.status, "interrupted");
    const interruptStatusWrite = Promise.withResolvers<void>();
    activeWorkflowInterruptStatusWrites.set(input.runId, interruptStatusWrite.promise);
    let statusWriteSettled = false;
    const settleStatusWrite = () => {
      if (statusWriteSettled) {
        return;
      }
      statusWriteSettled = true;
      interruptStatusWrite.resolve();
    };
    const writeInterrupted = async () => {
      let interrupted: WorkflowRunRecord;
      try {
        interrupted = await this.runStore.appendStatus(
          input.runId,
          "interrupted",
          this.clock?.nowIso() ?? new Date().toISOString()
        );
      } catch (error) {
        // The aborted runner can still finish a script that already returned while the children
        // are being stopped (the run reads running until this write): its terminal status wins.
        const current = await this.runStore.getRun(input.runId).catch(() => null);
        if (current == null || !isTerminalWorkflowRunStatus(current.status)) throw error;
        settleStatusWrite();
        onStatusWritten?.();
        return current;
      }
      settleStatusWrite();
      onStatusWritten?.();
      await this.notifyRunStatusChanged(interrupted);
      return interrupted;
    };
    const adapter = () => this.taskAdapterFactory?.(input.runId) ?? this.requireTaskAdapter();
    // Synchronous up to the hold and the abort (the first await follows them), so both still
    // happen in this tick; registered before any other interrupt can look it up.
    const interrupt = (async (): Promise<WorkflowRunRecord> => {
      try {
        // Stop the active coordinator only after ownership is validated; status writes can block
        // on I/O, but a mis-scoped request must not abort another workspace's run. The holds are
        // taken in the same tick as the abort, which also reaches nested runners through the
        // parent's signal, so the aborted runners are still before their exit.
        const ownHolds = this.holdActiveRunnerLeases(input.runId, interruptStatusWrite.promise);
        const held = new Set([...heldRunIds, ...ownHolds.keys()]);
        this.abortActiveRunner(input.runId);
        if (!held.has(input.runId)) {
          const interrupted = await writeInterrupted();
          await adapter().interruptRun?.();
          await (
            await this.interruptChildWorkflowRuns(input, visitedRunIds, held)
          ).tails;
          return interrupted;
        }
        // Written once the children and the nested runs settled, before the adapter's
        // archival/queue tail, which has no deadline; or after the adapter failed, since the
        // interrupt must take durable effect even when stopping a child fails.
        let nestedTails: Promise<void> = Promise.resolve();
        let statusWrite: Promise<WorkflowRunRecord> | undefined;
        const writeOnce = () =>
          (statusWrite ??= (async () => {
            const nested = await this.interruptChildWorkflowRuns(input, visitedRunIds, held);
            nestedTails = nested.tails;
            return await writeInterrupted();
          })());
        const terminated = await (
          adapter().interruptRun?.({
            onChildrenSettled: async () => {
              await writeOnce();
            },
          }) ?? Promise.resolve()
        ).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
        try {
          const interrupted = await writeOnce();
          await nestedTails;
          if (!terminated.ok) throw terminated.error;
          return interrupted;
        } finally {
          // The held runners release their leases right after the status write; return (or
          // throw) only then, so an immediate resume is not refused as "already active".
          settleStatusWrite();
          await Promise.all([...ownHolds.values()].map((leaseHold) => leaseHold.released));
        }
      } finally {
        settleStatusWrite();
        const latch = activeWorkflowInterruptStatusWrites.get(input.runId);
        if (latch === interruptStatusWrite.promise) {
          activeWorkflowInterruptStatusWrites.delete(input.runId);
        }
      }
    })();
    activeWorkflowInterrupts.set(input.runId, interrupt);
    try {
      return await interrupt;
    } finally {
      if (activeWorkflowInterrupts.get(input.runId) === interrupt) {
        activeWorkflowInterrupts.delete(input.runId);
      }
    }
  }

  /**
   * Interrupt the run's nested workflow runs concurrently. Resolves once each one wrote its own
   * "interrupted" status (or ended); `tails` settles when their cleanup finished too, rejecting
   * with the first failure.
   */
  private async interruptChildWorkflowRuns(
    input: { workspaceId: string; runId: string },
    visitedRunIds: Set<string>,
    heldRunIds: ReadonlySet<string>
  ): Promise<{ tails: Promise<void> }> {
    const childRuns = (await this.runStore.listRunStatusSnapshots()).filter(
      (snapshot) =>
        snapshot.workspaceId === input.workspaceId &&
        snapshot.parentWorkflow?.runId === input.runId &&
        !isTerminalWorkflowRunStatus(snapshot.status)
    );
    // Child workflow runs from older workflow scripts are still persisted separately;
    // interrupting the parent must also stop their run-scoped agents before returning.
    const interrupts = childRuns.map((childRun) => {
      const statusWritten = Promise.withResolvers<void>();
      const done = this.interruptRunTree(
        { workspaceId: input.workspaceId, runId: childRun.id },
        visitedRunIds,
        true,
        heldRunIds,
        () => statusWritten.resolve()
      );
      const settled = done.then(
        () => undefined,
        () => undefined
      );
      return { reached: Promise.race([statusWritten.promise, settled]), done };
    });
    await Promise.all(interrupts.map((interrupt) => interrupt.reached));
    const tails = Promise.allSettled(interrupts.map((interrupt) => interrupt.done)).then(
      (results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure != null) throw failure.reason;
      }
    );
    // Callers await `tails`; never leave it unobserved meanwhile.
    tails.catch(() => undefined);
    return { tails };
  }

  async retryRunFromCheckpointInBackground(
    input: ResumeWorkflowRunInput
  ): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing; see resumeRunInBackground.
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const run = await this.requireRunForWorkspace(input);
    const replaceScript = await this.admitResumeScript(run, input);
    assertWorkflowRunCanRetryFromCheckpoint(run, replaceScript != null);
    // A checkpoint retry dispatched in the background is non-blocking just like background resume:
    // persist notify_on_terminal before starting the background runner.
    await this.runStore.setAttentionPolicy(input.runId, "notify_on_terminal");
    await this.runInBackground(input.runId, "Background workflow checkpoint retry failed:", {
      allowRetryFromFailedCheckpoint: true,
      replaceScript,
      projectTrusted: input.projectTrusted,
    });
    await this.notifyRunStatusChanged(run, "running");
    return { runId: input.runId, status: "running", result: null };
  }

  async resumeRunInBackground(input: ResumeWorkflowRunInput): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing: refuse while the workspace is archiving/archived, and hold
    // the admission across the method so the archive sink observes a resume that has not yet
    // durably re-activated its run (see workflowArchiveAdmission).
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const run = await this.requireRunForWorkspace(input);
    const replaceScript = await this.admitResumeScript(run, input);
    assertWorkflowRunCanTransition(run.status, "running");
    // A run resumed in the background becomes non-blocking; persist so future stream-ends do not
    // re-force a task_await even if the run was originally started in the foreground.
    await this.runStore.setAttentionPolicy(input.runId, "notify_on_terminal");
    await this.runInBackground(input.runId, "Background workflow resume failed:", {
      allowResumeFromInterrupted: run.status === "interrupted",
      replaceScript,
      projectTrusted: input.projectTrusted,
    });
    await this.notifyRunStatusChanged(run, "running");
    return { runId: input.runId, status: "running", result: null };
  }

  async resumeRun(
    input: ResumeWorkflowRunInput & ForegroundWorkflowOptions
  ): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing; see resumeRunInBackground.
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const run = await this.requireRunForWorkspace(input);
    const replaceScript = await this.admitResumeScript(run, input);
    assertWorkflowRunCanTransition(run.status, "running");
    return await this.runForegroundWithAbortInterrupt({
      workspaceId: input.workspaceId,
      run,
      projectTrusted: input.projectTrusted,
      foreground: input,
      runnerOptions: { allowResumeFromInterrupted: run.status === "interrupted", replaceScript },
      backgroundedFailureMessage: "Backgrounded workflow resume failed:",
    });
  }

  async retryRunFromCheckpoint(
    input: ResumeWorkflowRunInput & ForegroundWorkflowOptions
  ): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing; see resumeRunInBackground.
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const run = await this.requireRunForWorkspace(input);
    const replaceScript = await this.admitResumeScript(run, input);
    assertWorkflowRunCanRetryFromCheckpoint(run, replaceScript != null);
    return await this.runForegroundWithAbortInterrupt({
      workspaceId: input.workspaceId,
      run,
      projectTrusted: input.projectTrusted,
      foreground: input,
      runnerOptions: { allowRetryFromFailedCheckpoint: true, replaceScript },
      backgroundedFailureMessage: "Backgrounded workflow checkpoint retry failed:",
    });
  }

  /**
   * Shared foreground runner choreography: abort-signal -> interrupt wiring, lease-scoped
   * runner abort registration, and self-backgrounding continuation.
   */
  private async runForegroundWithAbortInterrupt(input: {
    workspaceId: string;
    run: WorkflowRunStatusSnapshot;
    projectTrusted: boolean;
    foreground: ForegroundWorkflowOptions;
    runnerOptions: WorkflowResumeRunnerOptions;
    backgroundedFailureMessage: string;
  }): Promise<StartNamedWorkflowResult> {
    const runId = input.run.id;
    if (isAbortSignalAborted(input.foreground.abortSignal)) {
      // The caller was aborted before the runner started; leave the run in its current
      // (still resumable) state instead of churning status transitions.
      throw new Error(`Workflow run interrupted: ${runId}`);
    }

    await this.notifyRunStatusChanged(input.run, "running");

    const runnerAbortController = new AbortController();
    const leaseHold = new WorkflowRunnerLeaseHold();
    let unregisterRunnerAbort: () => void = () => undefined;
    const abortInterrupt = this.interruptRunOnAbort(
      input.workspaceId,
      runId,
      input.foreground.abortSignal,
      runnerAbortController
    );
    try {
      const runner = await this.createRunner(
        runId,
        input.runnerOptions.replaceScript?.workflow.name
      );
      const result = await runner.run(runId, {
        abortSignal: runnerAbortController.signal,
        leaseHold,
        onLeaseAcquired: () => {
          unregisterRunnerAbort = this.registerActiveRunnerAbortController(
            runId,
            input.workspaceId,
            runnerAbortController,
            leaseHold
          );
        },
        ...input.runnerOptions,
        backgroundOnMessageQueued: input.foreground.backgroundOnMessageQueued,
        attentionPolicy: input.foreground.attentionPolicy,
      });
      await this.notifyRunStatusChanged(input.run, "completed");
      return { runId, status: "completed", result };
    } catch (error) {
      if (error instanceof WorkflowRunBackgroundedError) {
        // The runner durably appended `backgrounded` before throwing, so the continuation
        // needs no resume/retry permission flags. Deliberately do NOT forward
        // `allowResumeFromInterrupted`/`allowRetryFromFailedCheckpoint` here: an
        // `interrupted` status observed by the continuation means someone interrupted the
        // run during the lease handoff, and that interrupt must win instead of being
        // silently reverted back to `running`. Likewise skip the continuation entirely
        // when this call was aborted (interruptRunOnAbort aborts our runner controller and
        // is concurrently transitioning the run to `interrupted`).
        await this.runStore.setAttentionPolicy(runId, "notify_on_terminal");
        await this.notifyRunStatusChanged(input.run, "backgrounded");
        if (!runnerAbortController.signal.aborted) {
          void this.runInBackground(runId, input.backgroundedFailureMessage, {
            projectTrusted: input.projectTrusted,
          }).catch(() => undefined);
        }
        return { runId, status: "backgrounded", result: null };
      }
      await this.notifyLatestRunStatus(runId);
      throw error;
    } finally {
      abortInterrupt.remove();
      try {
        await abortInterrupt.wait();
        await this.ensureInterruptedAfterAbort(
          input.workspaceId,
          runId,
          input.foreground.abortSignal
        );
      } finally {
        unregisterRunnerAbort();
      }
    }
  }

  async startWorkflowInBackground(input: StartWorkflowInput): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing; see resumeRunInBackground.
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const createdRun = await this.createWorkflowRun({
      ...input,
      attentionPolicy: "notify_on_terminal",
    });
    const runId = createdRun.id;
    let run: WorkflowRunRecord;
    try {
      await this.notifyRunStatusChanged(createdRun);
      await input.onRunCreated?.({ runId, status: "pending", result: null, run: createdRun });
      run = await this.runStore.appendStatus(
        runId,
        "running",
        this.clock?.nowIso() ?? new Date().toISOString()
      );
    } catch (error) {
      await this.interruptRunLeftPendingByFailedStart(runId);
      throw error;
    }
    await this.notifyRunStatusChanged(run);
    await input.onBackgroundRunCreated?.({ runId, status: "running", result: null, run });
    void this.runInBackground(runId, "Background workflow run failed:", {
      projectTrusted: input.projectTrusted,
    }).catch(() => undefined);
    return { runId, status: "running", result: null };
  }

  async startWorkflow(input: StartWorkflowInput): Promise<StartNamedWorkflowResult> {
    // Archive admission pairing; see resumeRunInBackground.
    using _archiveAdmission = acquireWorkflowArchiveAdmission(
      this.archiveAdmission,
      input.workspaceId
    );
    const createdRun = await this.createWorkflowRun(input);
    const runId = createdRun.id;
    await this.notifyRunStatusChanged(createdRun);
    try {
      await input.onRunCreated?.({ runId, status: "pending", result: null, run: createdRun });
    } catch (error) {
      await this.interruptRunLeftPendingByFailedStart(runId);
      throw error;
    }
    if (isAbortSignalAborted(input.abortSignal)) {
      await this.interruptRun({ workspaceId: input.workspaceId, runId });
      throw new Error(`Workflow run interrupted: ${runId}`);
    }

    const runnerAbortController = new AbortController();
    const leaseHold = new WorkflowRunnerLeaseHold();
    let unregisterRunnerAbort: () => void = () => undefined;
    const abortInterrupt = this.interruptRunOnAbort(
      input.workspaceId,
      runId,
      input.abortSignal,
      runnerAbortController
    );
    try {
      const runner = await this.createRunner(runId);
      const result = await runner.run(runId, {
        abortSignal: runnerAbortController.signal,
        leaseHold,
        ...(input.backgroundOnMessageQueued !== undefined
          ? { backgroundOnMessageQueued: input.backgroundOnMessageQueued }
          : {}),
        onLeaseAcquired: () => {
          unregisterRunnerAbort = this.registerActiveRunnerAbortController(
            runId,
            input.workspaceId,
            runnerAbortController,
            leaseHold
          );
        },
      });
      await this.notifyRunStatusChanged(createdRun, "completed");
      return { runId, status: "completed", result };
    } catch (error) {
      if (error instanceof WorkflowRunBackgroundedError) {
        await this.runStore.setAttentionPolicy(runId, "notify_on_terminal");
        await this.notifyRunStatusChanged(createdRun, "backgrounded");
        if (!runnerAbortController.signal.aborted) {
          void this.runInBackground(runId, "Backgrounded workflow run failed:", {
            projectTrusted: input.projectTrusted,
          }).catch(() => undefined);
        }
        return { runId, status: "backgrounded", result: null };
      }
      // An abort is already being settled as interrupted by interruptRunOnAbort.
      if (!runnerAbortController.signal.aborted) {
        await this.interruptRunLeftPendingByFailedStart(runId);
      }
      await this.notifyLatestRunStatus(runId);
      throw error;
    } finally {
      abortInterrupt.remove();
      await abortInterrupt.wait();
      unregisterRunnerAbort();
    }
  }

  /**
   * A start that fails before the run's first `running` status would leave it pending, and once
   * this process has exited crash recovery adopts such a run (getCrashRecoverableRun). The caller
   * saw the start fail, so settle the run as interrupted instead: inactive, and resumable on
   * request. If this write fails too (lock timeout, I/O), it is retried a few times: the write is
   * fenced and idempotent. Only if every try fails, or this process exits first, does the run stay
   * pending until a later backend adopts it (#5385; closing that needs a durable marker).
   * Declined when the run is no longer pending or a runner holds its lease (an explicit
   * workflow_resume of the pending run may have taken it while this start was failing); the run
   * never had a runner of this start's own, so there are no children to stop.
   */
  private async interruptRunLeftPendingByFailedStart(
    runId: string,
    retriesLeft = FAILED_START_CLEANUP_RETRIES
  ): Promise<void> {
    try {
      const interrupted = await this.runStore.interruptUnleasedPendingRun(
        runId,
        this.clock?.nowIso() ?? new Date().toISOString()
      );
      if (interrupted != null) {
        await this.notifyRunStatusChanged(interrupted);
      }
    } catch (error) {
      log.warn(
        `Could not interrupt workflow run '${runId}' after its start failed (${retriesLeft} retries left): ${getErrorMessage(error)}`
      );
      if (retriesLeft > 0) {
        const timer = setTimeout(() => {
          void this.interruptRunLeftPendingByFailedStart(runId, retriesLeft - 1).catch(
            (retryError: unknown) => {
              log.warn(`Failed-start cleanup retry threw: ${getErrorMessage(retryError)}`);
            }
          );
        }, this.runStore.getLeaseRenewalIntervalMs());
        unrefTimer(timer);
      }
    }
  }

  private async resumeCrashRecoveredRun(input: {
    runId: string;
    projectTrusted: boolean;
    failureMessage: string;
  }): Promise<boolean> {
    const projectTrusted = await this.resolveCurrentProjectTrust(input.projectTrusted);
    const candidate = await this.getReviewedCrashRecoverableRun(input.runId);
    if (candidate === "starter-not-gone") {
      // The pending run's starter may still crash before writing `running`, and nothing else
      // re-runs this scan, so check again later (the retry stops once the run leaves pending).
      this.scheduleCrashResumeRetry(input, this.runStore.getLeaseRenewalIntervalMs());
      return false;
    }
    const run = candidate;
    if (run == null || !canResumeRunWithCurrentTrust(run, projectTrusted)) {
      return false;
    }

    const retryDelayMs = await this.runStore.getLeaseRetryDelayMs(
      input.runId,
      this.clock?.nowMs() ?? Date.now()
    );
    if (retryDelayMs > 0) {
      this.scheduleCrashResumeRetry(input, retryDelayMs);
      return true;
    }

    try {
      await this.runInBackground(input.runId, input.failureMessage, { projectTrusted });
      return true;
    } catch (error) {
      if (isWorkflowRunAlreadyActiveError(error, input.runId)) {
        const nextRetryDelayMs = await this.runStore.getLeaseRetryDelayMs(
          input.runId,
          this.clock?.nowMs() ?? Date.now()
        );
        this.scheduleCrashResumeRetry(input, Math.max(1, nextRetryDelayMs));
        return true;
      }
      log.error(input.failureMessage, error);
      return false;
    }
  }

  /**
   * Admits what a resume runs: the run's stored script, or the corrected one the caller supplies
   * (returned for the runner to put in place under its lease). A corrected script gets the checks
   * of a new run, and must accept the args the run was started with.
   */
  private async admitResumeScript(
    run: WorkflowRunRecord,
    input: ResumeWorkflowRunInput
  ): Promise<WorkflowRunScriptReplacement | undefined> {
    const { script } = input;
    const continued =
      script == null
        ? run
        : { workflow: buildWorkflowScriptDescriptor(script), source: script.source };
    assertRunCanResumeWithCurrentTrust(continued, input.projectTrusted);
    await this.assertStoredRunReviewed(continued);
    if (script == null) {
      return undefined;
    }
    parseDeclaredPhasesFromSource(script.source);
    // Stored with the script, as a new run stores them: the script then receives the values
    // (its schema's defaults and coercions included) that this check accepted.
    return {
      workflow: continued.workflow,
      source: script.source,
      args: normalizeWorkflowArgsForSource(script.source, run.args).args,
    };
  }

  /**
   * Resume admission for a stored run (#6629): a plugin or skill run continues the source
   * snapshotted at start, never the current file, so that snapshot must still match the plugin's
   * consent record. Skill runs count too (#6777): a managed plugin skill's `workflow.js` has a
   * record. Built-in skills ship with Xum and pass. Fails closed when this service has no gate.
   */
  private async assertStoredRunReviewed(
    run: Pick<WorkflowRunRecord, "workflow" | "source">
  ): Promise<void> {
    const { scope } = run.workflow;
    const scriptPath = run.workflow.canonicalScriptPath ?? run.workflow.sourcePath;
    const sourceKind = storedRunSourceKind(run.workflow.sourceKind, scriptPath);
    if (sourceKind !== "plugin" && (sourceKind !== "skill" || scope === "built-in")) return;
    const gate = this.assertStoredPluginWorkflowReviewed;
    if (gate === undefined || scriptPath === undefined || scope === "built-in") {
      throw new Error("Xum cannot check this workflow's consent, so the run cannot resume");
    }
    await gate({
      scriptPath,
      source: run.source,
      scope,
      ...(run.workflow.skillPluginName !== undefined
        ? { skillPluginName: run.workflow.skillPluginName }
        : {}),
    });
  }

  /**
   * Crash recovery's candidate after `assertStoredRunReviewed` (#6629): a refused run is logged
   * and not recovered.
   */
  private async getReviewedCrashRecoverableRun(
    runId: string
  ): Promise<WorkflowRunRecord | "starter-not-gone" | null> {
    const candidate = await this.getCrashRecoverableRun(runId);
    if (candidate === null || candidate === "starter-not-gone") return candidate;
    try {
      await this.assertStoredRunReviewed(candidate);
      return candidate;
    } catch (error) {
      log.warn(`Not resuming workflow run ${runId}: ${getErrorMessage(error)}`);
      return null;
    }
  }

  private async resolveCurrentProjectTrust(fallback: boolean): Promise<boolean> {
    return (await this.getCurrentProjectTrusted?.()) ?? fallback;
  }

  /**
   * The run when crash recovery may take it; "starter-not-gone" for a pending run whose starter
   * is live or indeterminate; null otherwise.
   */
  private async getCrashRecoverableRun(
    runId: string
  ): Promise<WorkflowRunRecord | "starter-not-gone" | null> {
    let run: WorkflowRunRecord;
    try {
      run = await this.runStore.getRun(runId);
    } catch {
      return null;
    }
    if (run.status === "running" || run.status === "backgrounded") {
      return run;
    }
    if (run.status !== "pending" || run.parentWorkflow != null) {
      return null;
    }
    // createRun writes `pending` and the starter writes the first `running` later, so a
    // starter that died in between leaves a pending run with no lease and no runner. Adopt it
    // only on positive proof that the creating process is dead (judgeHolder); a legacy run
    // without starter evidence is left to an explicit workflow_resume.
    let starter: WorkflowRunStarterRecord | null;
    try {
      starter = await this.runStore.readRunStarter(runId);
    } catch (error) {
      // A record that exists but cannot be read now (EIO, EACCES) proves neither a legacy run
      // nor a dead starter: check again later, like a live starter (#5385).
      log.warn(
        `Could not read the starter record of pending workflow run '${runId}': ${getErrorMessage(error)}`
      );
      return "starter-not-gone";
    }
    if (starter == null) {
      return null;
    }
    // This very process: its start may still be running, and a start that failed here settled
    // the run as interrupted (interruptRunLeftPendingByFailedStart). It cannot die while this
    // check runs, so there is nothing to retry either.
    if (isThisProcessIncarnation(starter)) {
      return null;
    }
    const verdict = judgeHolder({ pid: starter.pid, identity: starter.identity }, false);
    return verdict.dead ? run : "starter-not-gone";
  }

  private scheduleCrashResumeRetry(
    input: { runId: string; projectTrusted: boolean; failureMessage: string },
    delayMs: number
  ): void {
    assert(delayMs > 0, "WorkflowService.scheduleCrashResumeRetry: delayMs must be positive");
    if (pendingCrashResumeTimers.has(input.runId)) {
      return;
    }
    const timer = setTimeout(() => {
      pendingCrashResumeTimers.delete(input.runId);
      void this.resumeCrashRecoveredRun(input).catch((error: unknown) => {
        log.error(input.failureMessage, error);
      });
    }, delayMs);
    unrefTimer(timer);
    pendingCrashResumeTimers.set(input.runId, timer);
  }

  private registerActiveRunnerAbortController(
    runId: string,
    workspaceId: string,
    controller: AbortController,
    leaseHold: WorkflowRunnerLeaseHold
  ): () => void {
    assert(runId.length > 0, "WorkflowService.registerActiveRunnerAbortController: runId required");
    const existing = activeWorkflowRunnerAbortControllers.get(runId);
    if (existing != null && existing !== controller) {
      existing.abort();
    }
    activeWorkflowRunnerAbortControllers.set(runId, controller);
    const unregisterLeaseHold = registerWorkflowRunnerLeaseHold(runId, leaseHold);
    // Registration happens at lease acquisition, while the entry point's archive admission is
    // still held, so the archive sink observes in-process workflow work continuously from
    // admission entry to terminal settlement (see workflowArchiveAdmission).
    const releaseInProcessWork = registerInProcessWorkflowRun(workspaceId);
    return () => {
      if (activeWorkflowRunnerAbortControllers.get(runId) === controller) {
        activeWorkflowRunnerAbortControllers.delete(runId);
      }
      unregisterLeaseHold();
      releaseInProcessWork();
    };
  }

  private abortActiveRunner(runId: string): void {
    activeWorkflowRunnerAbortControllers.get(runId)?.abort();
  }

  /**
   * Keep this process's active runners of `runId` and of its nested runs holding their leases
   * until `until` settles (see WorkflowRunnerLeaseHold). Returns the run ids whose hold was
   * granted, with their holds: a runner that is not registered or already began its exit is not
   * held.
   */
  private holdActiveRunnerLeases(
    runId: string,
    until: Promise<void>
  ): Map<string, WorkflowRunnerLeaseHold> {
    const held = new Map<string, WorkflowRunnerLeaseHold>();
    const visit = (id: string, depth: number) => {
      assert(depth <= MAX_NESTED_WORKFLOW_DEPTH, "WorkflowService: nested runner cycle");
      const entry = activeWorkflowRunnerLeaseHolds.get(id);
      // A nested runner is aborted only through its parent's signal: interrupting the nested run
      // itself cannot stop its coordinator, so it keeps the old order (status first).
      if (depth === 0 && entry?.parentRunId != null) return;
      if (entry?.leaseHold.tryHold(until) === true) held.set(id, entry.leaseHold);
      for (const [childId, child] of activeWorkflowRunnerLeaseHolds) {
        if (child.parentRunId === id) visit(childId, depth + 1);
      }
    };
    visit(runId, 0);
    return held;
  }

  private async ensureInterruptedAfterAbort(
    workspaceId: string,
    runId: string,
    callerAbortSignal: AbortSignal | undefined
  ): Promise<void> {
    // Only the caller's abort signal means this resume/retry should preserve an interrupt.
    // The runner controller can also be aborted during legitimate lease handoffs/replacements.
    if (callerAbortSignal?.aborted !== true) {
      return;
    }

    const run = await this.getRun({ workspaceId, runId });
    if (run == null || isTerminalWorkflowRunStatus(run.status)) {
      return;
    }

    await this.interruptRun({ workspaceId, runId });
  }

  private interruptRunOnAbort(
    workspaceId: string,
    runId: string,
    abortSignal: AbortSignal | undefined,
    runnerAbortController: AbortController | undefined
  ): { remove: () => void; wait: () => Promise<void> } {
    if (abortSignal == null) {
      return { remove: () => undefined, wait: () => Promise.resolve() };
    }
    let interruptPromise: Promise<void> | null = null;
    const interrupt = () => {
      // Hold the runner's lease in the same tick as the abort (see interruptRunTree): by the time
      // interruptRun gets to request it, the aborted runner may already be releasing it.
      // Released at the status write (not at the end): interruptRunTree waits for the held
      // runners to release their leases before it returns.
      const statusWritten = Promise.withResolvers<void>();
      const heldRunIds = new Set(this.holdActiveRunnerLeases(runId, statusWritten.promise).keys());
      // Cancel the coordinator before interrupt side effects can block on task cleanup or disk I/O.
      runnerAbortController?.abort();
      interruptPromise = (async () => {
        try {
          await this.interruptRunTree({ workspaceId, runId }, new Set(), false, heldRunIds, () =>
            statusWritten.resolve()
          );
        } catch {
          // The run may have completed or failed before the abort event was delivered.
        } finally {
          statusWritten.resolve();
        }
      })();
    };
    abortSignal.addEventListener("abort", interrupt, { once: true });
    return {
      remove: () => abortSignal.removeEventListener("abort", interrupt),
      wait: async () => {
        await interruptPromise;
      },
    };
  }

  private async createWorkflowRun(input: StartWorkflowInput): Promise<WorkflowRunRecord> {
    assert(
      input.workspaceId.length > 0,
      "WorkflowService.createWorkflowRun: workspaceId is required"
    );
    const runId = this.generateRunId();
    assert(runId.length > 0, "WorkflowService.createWorkflowRun: generated run id is required");

    const normalized = normalizeWorkflowArgsForSource(input.script.source, input.args, {
      defaultArgs: input.defaultArgs,
    });
    // Fail fast on invalid meta.phases before the durable run record exists,
    // mirroring argsSchema validation above (all issues enumerated at once).
    parseDeclaredPhasesFromSource(input.script.source);
    return await this.runStore.createRun({
      id: runId,
      workspaceId: input.workspaceId,
      workflow: buildWorkflowScriptDescriptor(input.script),
      source: input.script.source,
      args: normalized.args,
      ...(input.attentionPolicy != null ? { attentionPolicy: input.attentionPolicy } : {}),
      starter: { pid: process.pid, identity: getSelfIdentity() },
      now: this.clock?.nowIso() ?? new Date().toISOString(),
    });
  }

  private async runInBackground(
    runId: string,
    failureMessage: string,
    runnerOptions: WorkflowResumeRunnerOptions & {
      projectTrusted: boolean;
    }
  ): Promise<void> {
    const runStatus = await this.runStore.getRunStatusSnapshot(runId);
    const runner = await this.createRunner(runId, runnerOptions.replaceScript?.workflow.name);
    const runnerAbortController = new AbortController();
    const leaseHold = new WorkflowRunnerLeaseHold();
    let unregisterRunnerAbort: () => void = () => undefined;
    let startedSettled = false;
    let resolveStarted: (() => void) | null = null;
    let rejectStarted: ((error: unknown) => void) | null = null;
    const started = new Promise<void>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });
    const markStarted = () => {
      if (startedSettled) {
        return;
      }
      startedSettled = true;
      assert(resolveStarted != null, "WorkflowService.runInBackground: resolveStarted missing");
      resolveStarted();
    };
    const markStartFailed = (error: unknown) => {
      if (startedSettled) {
        return;
      }
      startedSettled = true;
      assert(rejectStarted != null, "WorkflowService.runInBackground: rejectStarted missing");
      rejectStarted(error);
    };
    const markLeaseAcquired = () => {
      unregisterRunnerAbort = this.registerActiveRunnerAbortController(
        runId,
        runStatus.workspaceId,
        runnerAbortController,
        leaseHold
      );
      markStarted();
    };
    const runPromise = runner
      .run(runId, {
        abortSignal: runnerAbortController.signal,
        leaseHold,
        onLeaseAcquired: markLeaseAcquired,
        backgroundOnMessageQueued: false,
        ...runnerOptions,
      })
      .then(async (result) => {
        await this.notifyRunStatusChanged(runStatus, "completed");
        await this.notifyBackgroundRunTerminal(runId, result);
      })
      .catch(async (error: unknown) => {
        const hadStarted = startedSettled;
        markStartFailed(error);
        if (!hadStarted && isWorkflowRunAlreadyActiveError(error, runId)) {
          return;
        }
        if (!(await this.isInterruptedBackgroundRun(runId))) {
          log.error(failureMessage, error);
        }
        await this.notifyLatestRunStatus(runId);
        await this.notifyBackgroundRunTerminal(runId, null);
      });
    this.backgroundRuns.add(runPromise);
    void runPromise.finally(() => {
      unregisterRunnerAbort();
      this.backgroundRuns.delete(runPromise);
    });
    return started;
  }

  private async isInterruptedBackgroundRun(runId: string): Promise<boolean> {
    assert(runId.length > 0, "WorkflowService.isInterruptedBackgroundRun: runId required");
    // interruptRun aborts the active runner before writing the durable interrupted status so
    // cancellation is prompt; wait for that status write before classifying the background exit.
    await activeWorkflowInterruptStatusWrites.get(runId);
    try {
      const run = await this.runStore.getRun(runId);
      return run.status === "interrupted";
    } catch {
      return false;
    }
  }

  private async notifyBackgroundRunTerminal(runId: string, result: unknown): Promise<void> {
    if (this.onBackgroundRunTerminal == null) {
      return;
    }

    let run: WorkflowRunRecord;
    try {
      run = await this.runStore.getRun(runId);
    } catch (error) {
      log.error("Failed to load terminal workflow run for notification:", error);
      return;
    }

    if (
      !WORKFLOW_BACKGROUND_CONTINUATION_STATUSES.has(run.status) &&
      !(this.notifyInterruptedBackgroundRunTerminal && run.status === "interrupted")
    ) {
      return;
    }

    try {
      await this.onBackgroundRunTerminal({ runId, status: run.status, result, run });
    } catch (error) {
      log.error("Workflow background terminal notification failed:", error);
    }
  }

  private async createNestedWorkflowRun(input: {
    parentRunId: string;
    stepId: string;
    inputHash: string;
    spec: WorkflowNestedWorkflowSpec;
  }): Promise<WorkflowRunRecord> {
    assert(
      input.parentRunId.length > 0,
      "WorkflowService.createNestedWorkflowRun: parentRunId required"
    );
    const childRunId = deriveChildWorkflowRunId({
      parentRunId: input.parentRunId,
      stepId: input.stepId,
      inputHash: input.inputHash,
    });
    const existing = await this.runStore.getRun(childRunId).catch(() => null);
    if (existing !== null) {
      // A replayed child continues its snapshot, so it passes the same admission as a resume.
      await this.assertStoredRunReviewed(existing);
      return existing;
    }
    // No existing child run for this replay identity; resolve and snapshot below.

    const resolveScript = this.resolveWorkflowScript;
    assert(resolveScript != null, "Nested workflows are not supported by this workflow service");
    const parentRun = await this.runStore.getRun(input.parentRunId);
    const childDepth = (parentRun.parentWorkflow?.depth ?? -1) + 1;
    assert(
      childDepth < MAX_NESTED_WORKFLOW_DEPTH,
      `Nested workflow depth limit exceeded (${MAX_NESTED_WORKFLOW_DEPTH})`
    );
    const script = await resolveScript(input.spec.scriptPath);
    const normalized = normalizeWorkflowArgsForSource(script.source, input.spec.args);
    // Same fail-fast declared-phase gate as top-level run creation.
    parseDeclaredPhasesFromSource(script.source);
    return await this.runStore.createRunIfAbsent({
      id: childRunId,
      workspaceId: parentRun.workspaceId,
      workflow: buildWorkflowScriptDescriptor(script),
      source: script.source,
      args: normalized.args,
      parentWorkflow: {
        runId: input.parentRunId,
        stepId: input.stepId,
        inputHash: input.inputHash,
        depth: childDepth,
      },
      now: this.clock?.nowIso() ?? new Date().toISOString(),
    });
  }

  private async createRunner(runId: string, replacedName?: string): Promise<WorkflowRunner> {
    // The run record always exists by the time a runner is created (create/resume/retry
    // paths persist it first), so resolve the display name for task labeling here.
    const workflowName =
      this.taskAdapterFactory != null
        ? (replacedName ?? (await this.runStore.getRun(runId)).workflow.name)
        : undefined;
    return new WorkflowRunner({
      runStore: this.runStore,
      runtimeFactory: this.runtimeFactory,
      taskAdapter: this.taskAdapterFactory?.(runId, workflowName) ?? this.requireTaskAdapter(),
      evaluationAdapter: this.evaluationAdapter,
      nestedWorkflowAdapter: {
        createRun: async (input) => {
          const run = await this.createNestedWorkflowRun(input);
          return { runId: run.id, name: run.workflow.name };
        },
        run: async (childRunId, options) => {
          const childRunner = await this.createRunner(childRunId);
          // Registered like a top-level runner's hold, so interrupting the parent keeps this
          // lease too (the parent's abort signal reaches this runner in the same tick).
          const leaseHold = new WorkflowRunnerLeaseHold();
          let unregisterLeaseHold: () => void = () => undefined;
          try {
            return await childRunner.run(childRunId, {
              ...options,
              leaseHold,
              onLeaseAcquired: () => {
                unregisterLeaseHold = registerWorkflowRunnerLeaseHold(childRunId, leaseHold, runId);
              },
            });
          } finally {
            unregisterLeaseHold();
          }
        },
      },
      runnerId: generateWorkflowRunnerOwnerId(this.runnerId, runId),
      ...(this.clock != null ? { clock: this.clock } : {}),
    });
  }

  private async requireRunForWorkspace(input: {
    workspaceId: string;
    runId: string;
  }): Promise<WorkflowRunRecord> {
    assert(input.workspaceId.length > 0, "WorkflowService: workspaceId is required");
    assert(input.runId.length > 0, "WorkflowService: runId is required");
    const run = await this.runStore.getRun(input.runId);
    if (run.workspaceId !== input.workspaceId) {
      throw new Error(`Workflow run not found: ${input.runId}`);
    }
    return run;
  }

  private requireTaskAdapter(): WorkflowTaskAdapter {
    assert(this.taskAdapter != null, "WorkflowService: taskAdapter is required");
    return this.taskAdapter;
  }
}

export interface WorkflowServiceContext {
  config: Config;
  aiService: AIService;
  evaluationService: EvaluationService;
  sessionUsageService: SessionUsageService;
  initStateManager: InitStateManager;
  workspaceService: WorkspaceService;
  taskService: TaskService;
  workflowRuntimeFactory: IJSRuntimeFactory;
  /** Its locks guard the parent's patch artifact index writes (phase 4: SessionLocks). */
  historyService: Pick<HistoryService, "locks">;
}

export interface WorkflowStartRequest {
  workspaceId: string;
  scriptPath: string;
  args?: unknown;
  runInBackground?: boolean | null;
  rawCommand?: string | null;
  continuationOptions?: SendMessageOptions | null;
}

export async function resolveWorkflowContext(
  context: WorkflowServiceContext,
  workspaceId: string,
  options: {
    onBackgroundRunTerminal?: (event: WorkflowBackgroundRunTerminalEvent) => Promise<void> | void;
    notifyInterruptedBackgroundRunTerminal?: boolean;
    projectPath?: string;
  } = {}
) {
  assert(workspaceId.length > 0, "resolveWorkflowContext: workspaceId is required");
  await context.initStateManager.waitForInit(workspaceId);
  const metadataResult = await context.aiService.getWorkspaceMetadata(workspaceId);
  if (!metadataResult.success) {
    throw new Error(metadataResult.error);
  }
  const metadata = metadataResult.data;
  const requestedWorkflowProjectPath = options.projectPath?.trim();
  const hasRequestedWorkflowProjectPath =
    requestedWorkflowProjectPath != null && requestedWorkflowProjectPath.length > 0;
  const workflowProjectPath = hasRequestedWorkflowProjectPath
    ? requestedWorkflowProjectPath
    : metadata.projectPath;
  const resolveWorkflowProjectTrusted = () =>
    hasRequestedWorkflowProjectPath
      ? isProjectTrusted(context.config, workflowProjectPath)
      : isWorkspaceProjectTrusted(context.config, metadata);
  const projectTrusted = resolveWorkflowProjectTrusted();
  const runtime = createRuntimeForWorkspace(metadata);
  const workspaceRootPath = resolveWorkspaceRootPath(metadata, runtime);
  const workflowExecutionProjectPath = hasRequestedWorkflowProjectPath
    ? appendSubProjectRelativePath(
        { ...metadata, subProjectPath: workflowProjectPath },
        runtime,
        workspaceRootPath
      )
    : appendSubProjectRelativePath(metadata, runtime, workspaceRootPath);
  const workspacePath = workflowExecutionProjectPath;
  const skillStorageContext = resolveSkillStorageContext({
    runtime,
    workspacePath,
    xumScope: context.aiService.resolveXumToolScopeForWorkspace(metadata, runtime, workspacePath),
    runtimeFactory: context.aiService.runtimeFactory,
  });
  const workflowRuntimeTempDir = runtime.normalizePath(".xum/tmp", workspacePath);

  return {
    workflowExecutionProjectPath,
    runtime,
    workspacePath,
    projectSearchRoot: workspaceRootPath,
    skillStorageContext,
    projectTrusted,
    service: new WorkflowService({
      archiveAdmission: context.workspaceService,
      notifyInterruptedBackgroundRunTerminal:
        options.notifyInterruptedBackgroundRunTerminal === true,
      runStore: new WorkflowRunStore({
        sessionDir: path.join(context.config.sessionsDir, workspaceId),
      }),
      runtimeFactory: context.workflowRuntimeFactory,
      evaluationAdapter: new WorkflowEvaluationAdapter({
        evaluationService: context.evaluationService,
        aiService: context.aiService,
        sessionUsageService: context.sessionUsageService,
        config: context.config,
        workspaceId,
        requestAnalyticsIngest: (usageWorkspaceId) => {
          context.workspaceService.emit("analyticsIngest", { workspaceId: usageWorkspaceId });
        },
      }),
      taskAdapterFactory: (runId, workflowName) =>
        createProductionWorkflowTaskAdapter({
          taskService: context.taskService,
          parentWorkspaceId: workspaceId,
          workflowRunId: runId,
          workflowName,
          defaultAgentId: DEFAULT_WORKFLOW_AGENT_ID,
          patchToolConfig: {
            workspaceId,
            cwd: workspacePath,
            runtime,
            runtimeTempDir: workflowRuntimeTempDir,
            workspaceSessionDir: path.join(context.config.sessionsDir, workspaceId),
            trusted: projectTrusted,
            sessionLocks: context.historyService.locks,
          },
          getProjectTrusted: resolveWorkflowProjectTrusted,
        }),
      // A nested workflow's path comes from the script, which an agent can write.
      resolveWorkflowScript: async (scriptPath) =>
        resolveWorkflowScript({
          scriptPath,
          runtime,
          workspacePath,
          projectSearchRoot: workspaceRootPath,
          projectTrusted: resolveWorkflowProjectTrusted(),
          skillStorageContext,
          runtimeFactory: context.aiService.runtimeFactory,
          sandboxGate: lazyFileToolSandboxGate(runtime, workspacePath, {
            env: await context.aiService.getWorkspaceSandboxEnv(metadata),
          }),
        }),
      assertStoredPluginWorkflowReviewed: (stored) =>
        assertStoredPluginWorkflowReviewed({
          ...stored,
          runtime,
          workspacePath,
          projectSearchRoot: workspaceRootPath,
          projectTrusted: resolveWorkflowProjectTrusted(),
          skillStorageContext,
          runtimeFactory: context.aiService.runtimeFactory,
        }),
      // Settled markers are keyed by the run's terminal generation, so a resumed run's next
      // terminal transition re-arms attention by itself; only the downgrade-compat stable
      // marker needs clearing when the run leaves terminal state (see
      // clearWorkflowRunDowngradeSettlement).
      onRunStatusChanged: async (event) => {
        if (!isTerminalWorkflowRunStatus(event.status)) {
          await context.taskService.clearWorkflowRunDowngradeSettlement({
            ownerWorkspaceId: event.workspaceId,
            runId: event.runId,
          });
        }
        await context.workspaceService.emitWorkflowRunActivity(event);
      },
      // Read paths (listRuns / stream subscribe) create services purely to observe runs, but
      // crash recovery can resume an orphaned background run on them: without a terminal
      // callback the settled run would owe its wake to the next sweep. Explicit callbacks
      // (slash-command continuations, retry) keep their custom behavior.
      onBackgroundRunTerminal:
        options.onBackgroundRunTerminal ??
        ((event) => {
          // Nested runs surface through their parent workflow, not their own wake.
          if (event.run.parentWorkflow != null) {
            return;
          }
          context.taskService.noteWorkflowRunTerminalAttention({
            ownerWorkspaceId: workspaceId,
            runId: event.runId,
            status: event.status,
          });
        }),
      getCurrentProjectTrusted: resolveWorkflowProjectTrusted,
      runnerId: "workflow-runner:" + workspaceId,
    }),
  };
}

export async function listWorkflowRuns(context: WorkflowServiceContext, workspaceId: string) {
  const { service, projectTrusted } = await resolveWorkflowContext(context, workspaceId);
  await service.resumeCrashedRuns({ workspaceId, projectTrusted });
  return await service.listRuns({ workspaceId });
}

export async function getWorkflowRun(
  context: WorkflowServiceContext,
  input: { workspaceId: string; runId: string }
) {
  const { service } = await resolveWorkflowContext(context, input.workspaceId);
  return await service.getRun(input);
}

export async function interruptWorkflowRun(
  context: WorkflowServiceContext,
  input: { workspaceId: string; runId: string }
) {
  const { service } = await resolveWorkflowContext(context, input.workspaceId);
  // The tool card installs this response as its newest snapshot; it ties with the
  // hydrated subscription update on updatedAt/sequence, so an unhydrated record
  // here would win the tie and drop the phase rail from the interrupted card.
  return hydrateWorkflowRunPhaseManifest(await service.interruptRun(input));
}

export async function getWorkflowRunStatuses(
  context: WorkflowServiceContext,
  runs: Array<{ workspaceId: string; runId: string }>
) {
  return getWorkflowRunStatusesForOwners(context.config, runs);
}

export async function listActiveWorkflowRuns(
  context: WorkflowServiceContext,
  workspaceIds: string[]
) {
  return listActiveWorkflowRunsForOwners(context.config, workspaceIds);
}

export function subscribeWorkflowRuns(
  context: WorkflowServiceContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<WorkflowRunStreamEvent> {
  return asyncIterableFromSubscription<WorkflowRunStreamEvent>({
    signal,
    subscribe: (push) =>
      workflowRunStreamHub.subscribe(workspaceId, (run) => {
        if (run.parentWorkflow == null)
          push({ type: "run-changed", run: hydrateWorkflowRunPhaseManifest(run) });
      }),
    initial: async () => ({
      type: "snapshot" as const,
      runs: await listWorkflowRuns(context, workspaceId),
    }),
  });
}

export async function resumeWorkflowRun(
  context: WorkflowServiceContext,
  input: { workspaceId: string; runId: string }
): Promise<StartNamedWorkflowResult> {
  using _archiveAdmission = acquireWorkflowArchiveAdmission(
    context.workspaceService,
    input.workspaceId
  );
  const { service, projectTrusted } = await resolveWorkflowContext(context, input.workspaceId);
  return service.resumeRunInBackground({ ...input, projectTrusted });
}

export async function retryWorkflowRunFromCheckpoint(
  context: WorkflowServiceContext,
  input: { workspaceId: string; runId: string }
): Promise<StartNamedWorkflowResult> {
  using _archiveAdmission = acquireWorkflowArchiveAdmission(
    context.workspaceService,
    input.workspaceId
  );
  const { service, projectTrusted } = await resolveWorkflowContext(context, input.workspaceId, {
    onBackgroundRunTerminal: (event) => {
      const name = event.run.workflow.sourcePath ?? event.run.workflow.name;
      return sendWorkflowRunTerminalContinuation(context.workspaceService, {
        ...event,
        workspaceId: input.workspaceId,
        rawCommand: "workflow_run " + name,
        name,
      });
    },
  });
  return service.retryRunFromCheckpointInBackground({ ...input, projectTrusted });
}

export async function startWorkflowRun(
  context: WorkflowServiceContext,
  input: WorkflowStartRequest,
  signal?: AbortSignal
): Promise<StartNamedWorkflowResult & { invocationMessagePersisted?: boolean }> {
  using _archiveAdmission = acquireWorkflowArchiveAdmission(
    context.workspaceService,
    input.workspaceId
  );
  let invocationMessagePersisted: boolean | undefined;
  let resolveInvocationPersistence: (persisted: boolean) => void = () => undefined;
  const invocationPersistence = new Promise<boolean>((resolve) => {
    resolveInvocationPersistence = resolve;
  });
  const rawCommandForContinuation = input.rawCommand;
  const continuationOptions = input.continuationOptions;
  const onBackgroundRunTerminal =
    rawCommandForContinuation != null && continuationOptions != null
      ? async (event: WorkflowBackgroundRunTerminalEvent) => {
          const persistedInvocation =
            invocationMessagePersisted === true ? true : await invocationPersistence;
          if (!persistedInvocation) {
            log.warn("Skipping slash workflow continuation without persisted invocation", {
              workspaceId: input.workspaceId,
              runId: event.runId,
            });
            return;
          }
          await sendWorkflowRunTerminalContinuation(context.workspaceService, {
            ...event,
            workspaceId: input.workspaceId,
            rawCommand: rawCommandForContinuation,
            name: input.scriptPath,
            continuationOptions,
          });
        }
      : undefined;

  if (input.rawCommand != null) {
    await context.workspaceService.waitForWorkspaceIdle(input.workspaceId, {
      signal,
      manualFollowUp: true,
    });
  }
  const resolved = await resolveWorkflowContext(context, input.workspaceId, {
    onBackgroundRunTerminal,
  });
  const script = await resolveWorkflowScript({
    scriptPath: input.scriptPath,
    runtime: resolved.runtime,
    workspacePath: resolved.workspacePath,
    projectSearchRoot: resolved.projectSearchRoot,
    projectTrusted: resolved.projectTrusted,
    skillStorageContext: resolved.skillStorageContext,
    runtimeFactory: context.aiService.runtimeFactory,
  });
  if (input.rawCommand != null) {
    await context.workspaceService.prepareManualWorkflowInvocation(input.workspaceId);
  }
  const args = input.args === undefined ? {} : input.args;
  const startInput: StartWorkflowInput = {
    script,
    workspaceId: input.workspaceId,
    projectTrusted: resolved.projectTrusted,
    args,
    ...(input.rawCommand != null
      ? { defaultArgs: { projectPath: resolved.workflowExecutionProjectPath } }
      : {}),
  };
  const persistInvocation = async (details: {
    runId: string;
    status: WorkflowRunStatus;
    result: unknown;
    run?: WorkflowRunRecord;
  }) => {
    assert(input.rawCommand != null, "Workflow invocation persistence requires rawCommand");
    try {
      invocationMessagePersisted = await context.workspaceService.appendWorkflowRunInvocation({
        workspaceId: input.workspaceId,
        rawCommand: input.rawCommand,
        scriptPath: input.scriptPath,
        args,
        runId: details.runId,
        status: details.status,
        result: details.result,
        ...(details.run != null ? { run: details.run } : {}),
      });
    } finally {
      resolveInvocationPersistence(invocationMessagePersisted === true);
    }
  };

  const result =
    input.runInBackground === true
      ? await resolved.service.startWorkflowInBackground({
          ...startInput,
          ...(input.rawCommand != null ? { onBackgroundRunCreated: persistInvocation } : {}),
        })
      : await resolved.service.startWorkflow({ ...startInput, abortSignal: signal });
  if (input.rawCommand == null) {
    return result;
  }
  if (input.runInBackground !== true) {
    const run = await resolved.service.getRun({
      workspaceId: input.workspaceId,
      runId: result.runId,
    });
    await persistInvocation({ ...result, ...(run != null ? { run } : {}) });
  }
  return { ...result, invocationMessagePersisted };
}

export async function listWorkflowScripts(
  context: WorkflowServiceContext,
  workspaceId: string
): ReturnType<typeof discoverWorkflowScripts> {
  const resolved = await resolveWorkflowContext(context, workspaceId);
  return discoverWorkflowScripts({
    runtime: resolved.runtime,
    workspacePath: resolved.workspacePath,
    projectSearchRoot: resolved.projectSearchRoot,
    projectTrusted: resolved.projectTrusted,
    skillStorageContext: resolved.skillStorageContext,
    runtimeFactory: context.aiService.runtimeFactory,
  });
}

export function buildWorkflowScriptDescriptor(
  script: ResolvedWorkflowScript
): WorkflowScriptDescriptor {
  return {
    name: getWorkflowScriptDefinitionName(script),
    description:
      parseWorkflowDescription(script.source) ?? `Workflow script ${script.canonicalScriptPath}`,
    // Skill and plugin scripts carry their discovery scope (project/global/built-in);
    // workspace-file and inline scripts are project-trust-gated by definition.
    scope:
      script.sourceKind === "skill" || script.sourceKind === "plugin"
        ? (script.scope ?? "global")
        : "project",
    sourcePath: script.canonicalScriptPath,
    requestedScriptPath: script.requestedScriptPath,
    canonicalScriptPath: script.canonicalScriptPath,
    sourceKind: script.sourceKind,
    sourceHash: script.sourceHash,
    ...(script.skillPluginName !== undefined ? { skillPluginName: script.skillPluginName } : {}),
    executable: true,
  };
}

function getWorkflowScriptDefinitionName(
  script: ResolvedWorkflowScript
): WorkflowScriptDescriptor["name"] {
  const displayName = parseWorkflowName(script.source);
  const fallbackSource =
    script.sourceKind === "inline"
      ? `inline-${script.sourceHash.slice(0, 12)}`
      : (script.relativePath ?? script.resolvedPath ?? script.canonicalScriptPath);
  const basename = displayName ?? path.basename(fallbackSource, ".js");
  const normalized = basename
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return normalized.length > 0 ? normalized : "workflow";
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer !== "object" || timer == null || !("unref" in timer)) {
    return;
  }
  if (typeof timer.unref === "function") {
    timer.unref();
  }
}

function isAbortSignalAborted(abortSignal?: AbortSignal): boolean {
  return abortSignal?.aborted === true;
}

function canResumeRunWithCurrentTrust(
  run: Pick<WorkflowRunRecord, "workflow">,
  projectTrusted: boolean
): boolean {
  return run.workflow.scope !== "project" || projectTrusted;
}

function assertRunCanResumeWithCurrentTrust(
  run: Pick<WorkflowRunRecord, "workflow">,
  projectTrusted: boolean
): void {
  if (!canResumeRunWithCurrentTrust(run, projectTrusted)) {
    throw new Error("Project trust is required to resume project-local workflow runs");
  }
}

function assertWorkflowRunCanRetryFromCheckpoint(
  run: WorkflowRunRecord,
  correctedScript: boolean
): void {
  const eligibility = getWorkflowCheckpointRetryEligibility(run, { correctedScript });
  if (!eligibility.canRetry) {
    throw new Error(eligibility.reason ?? "Workflow run cannot be retried from checkpoint");
  }
}

function assertWorkflowRunCanTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): void {
  if (from === "completed" || from === "failed") {
    throw new Error(`Cannot transition workflow run from ${from} to ${to}`);
  }
}

function generateWorkflowRunnerOwnerId(baseRunnerId: string, runId: string): string {
  assert(baseRunnerId.length > 0, "WorkflowService: base runner id is required");
  assert(runId.length > 0, "WorkflowService: run id is required for runner owner id");
  // Lease ownership must fence individual runner processes, not just the workspace/request that
  // created them, so stale runners cannot renew or release a replacement runner's lease.
  return `${baseRunnerId}:${runId}:${crypto.randomBytes(8).toString("hex")}`;
}

function generateWorkflowRunId(): string {
  return `${WORKFLOW_RUN_TASK_ID_PREFIX}${crypto.randomBytes(8).toString("hex")}`;
}
