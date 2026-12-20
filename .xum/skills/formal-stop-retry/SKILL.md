---
name: formal-stop-retry
description: "Model-check (TLA+ with TLC) that a Stop ends the stream auto-retry loop, so no automatic retry starts a stopped workspace's turn again. Use when a change touches RetryManager, AgentSession's auto-retry or stream-error handling (handleStreamError, handleStreamFailureForAutoRetry, retryActiveStream, resumeStream), a Stop path (WorkspaceService/AgentSession interruptStream, TaskStopLatch, interruptWorkspaceTurn, failAgentTaskForHardTimeout), the stop latch or abandonAutoRetry, the compaction cancellation record, or startup recovery (runStartupRecovery, scheduleStartupAutoRetryIfNeeded, StartupRecovery, the workspace-turn handle read); run `make formal-check`."
---

# Formal check: a Stop ends the auto-retry loop

**Property.** After a Stop, the auto-retry loop never starts that workspace's turn again on its own, also not after a backend restart. When it breaks, the agent keeps calling the model and editing the checkout after the user stopped it.

Tests drive a Stop and a stream error one step after another. The break needs a Stop to land while a stream error's handling, a retry backoff or a fired retry's preflight waits at an await, and TLC checks every order of those steps. `src/node/services/stopEndsAutoRetry.repro.test.ts` replays the Stop paths it found broken on the real ServiceContainer.

**`make formal-check` never reads `src/`.** A green run says nothing about a code change until `StopRetry.tla` describes that code.

## Does my change touch the verified code?

Model confirmed against the code in: #7903

That line names the PR the model was last confirmed against; its merge commit is the sync commit. Write your PR number there only after you confirmed that the model describes the code at your commit, with or without a model change. `scripts/formalStopRetrySkill.test.ts` checks the line, every name this folder cites, and that every caller of the arm and latch entry points is named here.

Diff every file this folder cites, plus each file that sets `disableAutoRetry`, since the sync commit (uncommitted edits included):

```sh
pr=$(sed -n 's/^Model confirmed against the code in: #//p' .xum/skills/formal-stop-retry/SKILL.md)
sync=$(git log -1 --format=%H --grep="(#$pr)\$")
git diff "${sync:?no merge commit of #$pr in this history}" -- \
  $(grep -rhoE 'src/[A-Za-z0-9/._-]+\.tsx?' .xum/skills/formal-stop-retry | sort -u) \
  $(git grep -l disableAutoRetry -- src ':!*.test.*')
```

Read the diff of the functions below, not only the file list. The model needs another look when a change adds an await inside a row, moves a check across an await, or adds a Stop path.

| Model action | Code |
| --- | --- |
| `StreamErrors`, `PolicySettles` | `src/node/services/agentSession.ts` `handleStreamError`: its entry, which keeps the turn's `activeStreamContext.admissionAutoRetryStops`, and its tail; `src/node/services/turnCoordinator.ts` `consumeCompletion` |
| `PolicyCaptures` | `handleStreamError` awaits `restoreGoalAccountingSnapshot` and `chargeEvaluatorSpendToGoal`, then `handleStreamFailureForAutoRetry` captures `isCurrent` |
| `PolicySchedules`, `RetryReschedules` (`MayArm`, `PolicyMayArm`) | `handleStreamFailureForAutoRetry`: `compactionRecoveryBlocked`, the preference load, `isCurrent`, `autoRetryStops`, then `src/node/services/retryManager.ts` `RetryManager.handleStreamFailure` |
| `RetryFires` | `scheduleRetry` (the fiber's guards, `onRetry`), `retryActiveStream`, `resumeStream` up to `applyAutoRoutedResume` |
| `RetryRoutes` | `resumeStream`: the `isBusy` check |
| `RetryGate` | `resumeStream`: `captureCompactionReplacement`, `compactionRecoveryBlocked`, the pricing gate, the synchronous gate (`compactionStopGeneration`, the retry signal, `isStopInProgress`) and `coordinator.prepare`; `streamWithHistory` keeps the resumed turn's `admissionAutoRetryStops` |
| `RetryReschedules` | `retryActiveStream`: its `handleStreamFailureForAutoRetry` calls after a resume that did not start or failed |
| `StopBegins` (ui, api) | `src/node/services/workspaceService.ts` `interruptStream` (`latchHardInterruptCascade`, the start of `setAutoRetryEnabled`); `agentSession.ts` `interruptStream` (`cancelCompaction`, `RetryManager.abandon`); `src/node/services/compactionCancellation.ts` `cancel`, `blocksRecovery`. The model reads `cancelDebt` in `MayArm` and in `RetryGate`, like the code's two `compactionRecoveryBlocked` calls, and `api` fails only without both: removing one is not caught |
| `StopBegins` (task) | `src/node/services/taskStopLatch.ts` `beginWorkspaceStop`, from `src/node/services/taskService.ts` `stopDescendantAgentTaskUnderLifecycleLock`, `terminateAllDescendantAgentTasks`, `terminateDescendantAgentTask`, `stopFailedTaskLaunch` and `failAgentTaskTerminally` |
| `StopBegins` (turn) | `src/node/services/workspaceTurnManager.ts` `interruptWorkspaceTurn`: `settledInterruptResult` refuses a `completed` or `error` handle and ends at once for an explicit-Stop or supersede handle; `latchUnlessSuperseded` reads the replayed row of a handle that restart recovery settled, then `latchWorkspaceStopsInProgress` under the publication lock. A queued handle latches too but abandons nothing; the model has none ("interrupting a queued workspace turn leaves the running turn's retry armed") |
| `TurnWrites` | `interruptWorkspaceTurn`: `latchUnlessSuperseded` reads the row again under the latch; `isSupersededRestartInterrupt` and `ownsRetryRow` (`findLastRetryUserMessage` and `retriedWorkspaceTurn` in `src/node/services/retryUserMessage.ts`, which AgentSession's retry and startup recovery share; a compaction row counts through `getCompactionFollowUpContent`); then `retireSettledOutcomeFields`, `upsertWorkspaceTurn` (`interrupted`, no error), `bumpWorkspaceStopEpoch` and last `deleteReplacedRestartWakes` |
| `StopBegins` (timeout) | `taskService.ts` `failAgentTaskForHardTimeout`: `clearQueue`, `abandonAutoRetry` |
| `TurnAbandons` | `interruptWorkspaceTurn`: `WorkspaceService.abandonAutoRetry`, which also reaches a session still in its startup recovery (`transientStartupRecoverySessions`). Only the model pins that lookup: `turn` fails without it, no repro test does |
| `TurnStopReleases` | `interruptWorkspaceTurn`: `releaseStopLatch` in the method-level `finally` |
| `TimeoutFails` | `failAgentTaskTerminally`: `hasLiveTaskExecution`, then `beginWorkspaceStop` and the task cleanup, or nothing for an idle task |
| `TaskCleanupAbandons` | `taskStopLatch.ts` `runWorkspaceStopCleanup` and `retirePendingWork` (`clearQueue`, `abandonAutoRetry` through `src/node/services/taskWorkspaceSeam.ts`); AgentSession's `abandonAutoRetry` counts `autoRetryStops` |
| `StopAbortsStream` | `agentSession.ts` `interruptStream` (`streamManager.stopStream`); `aiService.stopStream` in `runWorkspaceStopCleanup`, `interruptWorkspaceTurn` and `failAgentTaskForHardTimeout` |
| `StopJoinsPolicy` | `agentSession.ts` `interruptStream`: `interruptedPolicy` from `turnCoordinator.ts` `captureInterruptSettlement` |
| `StopReleases` | `workspaceService.ts` `interruptStream`: the opt-out join, then `releaseHardStopLatch` in the `finally` |
| `OptOutApplies` | `applyAutoRetryEnabled` with `enabled: false` |
| `TaskStopReleases` | `taskStopLatch.ts` `recheckWorkspaceStopRelease` |
| `Restart` | A new backend on the same `XUM_ROOT`: `readAutoRetryState` loads the opt-out, `readCompactionCancellation` the cancellation record; the handle stays in the owner's `task-handles` (`src/node/services/taskHandleStore.ts`) |
| `StartupBegins` | `workspaceService.ts` `initialize` (skips sub-agents) and `startStartupRecovery`; `runStartupRecovery` up to the check |
| `StartupSchedules` | `scheduleStartupAutoRetryIfNeeded`: `compactionRecoveryBlocked`, the `isCurrent` capture, then the preference and the tail read |
| `StartupReads` | `startupWorkspaceTurnOutcome`: `isWorkspaceTurnStopped` (`interrupted` without an error) for the turn the tail's retry row resumes (`retriedWorkspaceTurn`), then `isCurrent`. A handle that restart recovery settled has an error and still resumes ("a restart still resumes a workspace turn that restart recovery settled as interrupted") |
| `StartupArms` | `scheduleStartupAutoRetryIfNeeded`: the derivation, then `handleStreamFailureForAutoRetry` with `isCurrent` |
| `StaleSettles` | `workspaceTurnManager.ts` `settleStaleWorkspaceTurn` (`WORKSPACE_TURN_STALE_RESTART_ERROR`, when `isLiveWorkspaceTurn` finds nothing live), from the startup sweep (`countActiveWorkspaceTurnsInGlobalScan`) and the active-turn scans (`listActiveWorkspaceTurnTaskIdsForOwner`, `normalizeWorkspaceTurnRecord`) |

Stop kinds, one `<kind>.cfg` each: `ui` is a Stop with `disableAutoRetry: true` (the renderer's Stop paths); `api` is one without it, such as an ACP cancel (`src/node/acp/agent.ts`) or an API call (`src/node/orpc/router.ts`); `task` is a `TaskStopLatch` stop (a parent's Stop cascade, `task_stop` on a sub-agent, a failed launch, a removal, a terminal stream failure while work is live); `turn` is `task_stop` on a workspace-turn ID; `timeout` is a workflow step's hard timeout.

What the model leaves out, and why each gap is safe or which test covers it, heads `StopRetry.tla`. Read it before you trust a green run for a path it names.

## Run it

`make formal-check`. One config: `.xum/skills/formal-stop-retry/check.sh task`. The script's header lists its env knobs and exit codes, and its first line names the folder of the TLC logs.

## Read a failure

Read every TLC result with the pstack `/statechart` skill: give it `StopRetry.tla` and the failing config, and it shows each violation as its shortest path in plain words. Without pstack, read `<config>.log`: each `State N:` block starts with the action TLC took, and a `StopEndsRetries` violation ends in a `RetryGate` step that starts a turn after the Stop began.

Then decide whether it is a real bug or a modeling error:

1. Replay the path in the real code, one step per action, like the repro tests: the real ServiceContainer from `tests/ipc/setup`, a mock language model whose first stream fails, and a spy that holds the await the path suspends at (`restoreGoalAccountingSnapshot` for `PolicyCaptures`). After the Stop, check the retry state: a pending backoff (`hasPendingAutoRetry`) or an `auto-retry-scheduled` or `auto-retry-starting` chat event since the Stop. Do not wait out the backoff and count requests: a slow runner then passes with the bug present.
2. If the replay leaves a retry armed or fired after the Stop, it is a bug. Keep the test, fix the code, and do not weaken the property.
3. If it does not, assume the model is wrong until you find the guard it misses. The first model missed the compaction cancellation record that a ui or api Stop's `cancelCompaction` publishes, and reported a false `api` bug until it gained `cancelDebt`.

## Change the model

1. Edit the action that stands for the changed code. The header of `StopRetry.tla` says how much code one action spans.
2. A new Stop path gets a Stop kind and a config with its own verdict in `check.sh`'s `expected_for`.
3. Run `make formal-check`. Then break the change on purpose in the real code and in the model, check that a config fails, and revert both.
4. Move the sync line above.

The pstack `/maintain-formal-verification-skill` skill, where installed, brings the model back in line after changes that skipped this check.
