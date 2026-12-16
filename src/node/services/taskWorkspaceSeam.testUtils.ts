import { Err, Ok } from "@/common/types/result";
import type { AgentTaskIntegration, WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { NO_JOB_ACTIVITY } from "@/node/utils/processGroupActivity";

export function makeWorkspaceHostFake(overrides: Partial<WorkspaceHost> = {}): WorkspaceHost {
  return {
    deferWorkspaceCleanup: (run) => {
      run().catch(() => undefined);
    },
    sendMessage: () => Promise.resolve(Ok(undefined)),
    grantPendingDefaultUnrelatedWorkspaceConsent: () => Promise.resolve(),
    clearPendingDefaultUnrelatedConsent: () => Promise.resolve(),
    clearDelegatedCreationMark: () => Promise.resolve(),
    markDelegatedCreationInterrupted: () => Promise.resolve(false),
    resumeStream: () => Promise.resolve(Ok({ started: true })),
    clearQueue: () => Ok(undefined),
    abandonAutoRetry: () => undefined,
    waitForIdleAndNoQueuedMessages: () => Promise.resolve(),
    refuseUnavailableGoalTurnAgent: () => Promise.resolve(null),
    // No session behind the fake, so no compaction decision (WorkspaceService without a session).
    // Tests that model a compaction handing completion to its durable follow-up override this.
    waitForPendingCompactionCompletionDecision: () => Promise.resolve(undefined),
    waitForPendingStreamErrorRecoveryDecision: () => Promise.resolve(undefined),
    getStartupRecoveryState: () => Promise.resolve("interrupted"),
    dispatchPendingCompactionFollowUp: () => Promise.resolve(Ok(false)),
    acquireIdleTurnExclusion: () => Ok({ [Symbol.dispose]: () => undefined }),
    isShuttingDown: () => false,
    isBusyForMessage: () => false,
    hasQueuedMessages: () => false,
    hasPendingUserInput: () => false,
    promotedToolEndWouldLeadQueue: () => true,
    hasPendingQueuedOrPreparingTurn: () => false,
    drainQueuedMessagesIfIdle: () => undefined,
    hasPendingAutoRetry: () => false,
    hasExhaustedAutoRetryLimit: () => false,
    hasPendingBashMonitorWakeContinuation: () => false,
    hasPendingWorkspaceTurnContinuation: () => false,
    hasQueuedWorkspaceTurn: () => false,
    removeQueuedWorkspaceTurn: () => Ok(true),
    removeQueuedMessagesByDedupeKeyPrefix: () => Ok(0),
    getQueueCutCutter: () => undefined,
    countQueuedAgentPeerMessages: () => 0,
    getTurnGeneration: () => undefined,
    clearQueueCutReceipts: () => undefined,
    getQueueCutReceipt: () => undefined,
    markQueueCutSourceHandled: () => undefined,
    disposeQueueCut: () => false,
    onQueuedMessageChanged: () => () => undefined,
    getActiveTurnGeneration: () => undefined,
    getContextMutationEpoch: () => 0,
    isContextMutating: () => false,
    onWorkspaceTurnSettled: () => () => undefined,
    onWorkspaceTurnSuperseded: () => () => undefined,
    archive: () => Promise.resolve(Ok({ kind: "archived" })),
    archiveWhileTaskTreeLocked: () => Promise.resolve(Ok({ kind: "archived" })),
    unarchiveWhileTaskTreeLocked: () => Promise.resolve(Ok(undefined)),
    preflightArchive: () => Promise.resolve(Ok({ kind: "ready" })),
    preflightArchiveCascade: () => Promise.resolve(Ok({ targetPaths: [], subagents: [] })),
    // No live activity grants the hold so task tests reach interruption behavior.
    acquirePreInterruptionArchiveHold: () => Ok({ [Symbol.dispose]: () => undefined }),
    listLiveWorkspaceActivity: () => ({
      streaming: false,
      queuedMessages: false,
      backgroundBashProcesses: false,
      terminalSessions: false,
      desktopViewers: false,
    }),
    getStoppablePreparingWorkspaceTurn: () => undefined,
    waitForIdle: () => Promise.resolve(),
    hasRunningBackgroundBashProcesses: () => Promise.resolve(false),
    listRunningExitWakeProcesses: () => [],
    // No signal of activity: every check of a report hold finds its jobs quiet.
    readProcessActivity: (_workspaceId, processes) =>
      Promise.resolve(processes.map(() => NO_JOB_ACTIVITY)),
    retireExitWakes: () => [],
    hasUntrackableExternalAppOpen: () => Promise.resolve(false),
    // Keep-style behavior makes archive eligibility independent of untracked files.
    isSnapshotArchiveEligibilityMutationSensitive: () => false,
    remove: () => Promise.resolve(Ok(undefined)),
    removeWhileTaskTreeLocked: () => Promise.resolve(Ok(undefined)),
    create: () => Promise.resolve(Err("workspaceHost.create not mocked")),
    createScratch: () => Promise.resolve(Err("workspaceHost.createScratch not mocked")),
    createSharedCheckout: () =>
      Promise.resolve(Err("workspaceHost.createSharedCheckout not mocked")),
    // Task-create tests exercise launch flow, not plugin-override sanitization.
    sanitizeMaterializedTaskWorkspace: () => Promise.resolve(undefined),
    discardExtensionMetadataEntry: () => Promise.resolve(),
    registerExternalBackgroundInit: () => undefined,
    getInfo: () => Promise.resolve(null),
    updateTitle: () => Promise.resolve(Ok(undefined)),
    emit: () => true,
    emitChatEvent: () => undefined,
    isExperimentEnabled: () => false,
    isWorkflowInvocationCurrent: () => Promise.resolve(true),
    getWorkflowInvocationCurrentness: () => Promise.resolve("current" as const),
    getWorkflowInvocationBoundaryMessageId: () => Promise.resolve(null),
    ...overrides,
  };
}

/** Attempt id the fake's derived reawakenInterruptedTask reports for a successful rescue. */
export const FAKE_REAWAKENED_ATTEMPT_ID = "att_00000000000000fa";

export function makeAgentTaskIntegrationFake(
  overrides: Partial<AgentTaskIntegration> = {}
): AgentTaskIntegration {
  const fake: AgentTaskIntegration = {
    withTaskTreeLifecycleLock: <T>(_workspaceId: string, operation: () => Promise<T>): Promise<T> =>
      operation(),
    hasDescendantAgentTasks: () => false,
    listWorkspaceRemovalDescendants: () => [],
    listArchiveCascadeDescendants: () => [],
    removeAcknowledgedDescendantsWhileTaskTreeLocked: () => Promise.resolve(Ok(undefined)),
    hasActiveDescendantAgentTasksForWorkspace: () => false,
    hasActiveTopLevelWorkflowRunsForWorkspace: () => Promise.resolve(false),
    hasLiveAgentTaskContinuation: () => false,
    getAgentTaskStatus: () => undefined,
    resetAutoResumeCount: () => undefined,
    noteWorkspaceRemoved: () => undefined,
    waitForPatchJobsOf: () => Promise.resolve(),
    acknowledgeAgentReports: () => Promise.resolve(new Set<string>()),
    backgroundForegroundWaitsForWorkspace: () => 0,
    markInterruptedTaskRunning: () => Promise.resolve(false),
    admitTaskWorkspaceTurn: () => ({ kind: "not-a-task" as const }),
    restoreInterruptedTaskAfterResumeFailure: () => Promise.resolve(),
    markParentWorkspaceInterrupted: () => undefined,
    persistHardStop: () => Promise.resolve(),
    liftHardStop: () => Promise.resolve(),
    isWorkspaceHardStopped: () => Promise.resolve(false),
    latchHardInterruptCascade: () => undefined,
    terminateAllDescendantAgentTasks: () => Promise.resolve([]),
    noteWorkspaceUnarchived: () => Promise.resolve(),
    noteExitWakeEndedWithoutWake: () => undefined,
    heldWorkspaceTurnCorrelation: () => undefined,
    settleOwedChildGoalPause: () => Promise.resolve(),
    stopAgentTaskForArchiveWhileTaskTreeLocked: () => Promise.resolve(),
    isWorkspaceStopInProgress: () => false,
    isWorkspaceTurnStopped: () => Promise.resolve(false),
    getWorkspaceStopEpoch: () => 0,
    reactivateInactiveAgentTaskFromBashMonitorWake: () => Promise.resolve(null),
    reactivateReportedAgentTaskForQuestionAnswer: () => Promise.resolve(null),
    // Derived from the (possibly overridden) boolean rescue, so suites that script only
    // markInterruptedTaskRunning keep driving the outcome WorkspaceService consumes.
    reawakenInterruptedTask: async (workspaceId) =>
      (await fake.markInterruptedTaskRunning(workspaceId))
        ? { kind: "reawakened", attemptId: FAKE_REAWAKENED_ATTEMPT_ID, statusChanged: true }
        : { kind: "not-applicable" },
    ...overrides,
  };
  return fake;
}
