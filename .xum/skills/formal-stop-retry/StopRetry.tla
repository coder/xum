------------------------------- MODULE StopRetry -------------------------------
(***************************************************************************)
(* Property: after a Stop, the stream auto-retry loop never starts that    *)
(* workspace's turn again on its own.                                       *)
(*                                                                         *)
(* One workspace, one AgentSession, one RetryManager, and one backend       *)
(* restart before, during or after the Stop's lifetime (never inside the   *)
(* Stop). Each action is the code between two awaits that can yield to     *)
(* other work (I/O, an IPC call, a timer); a microtask-only await does not *)
(* split an action. SKILL.md maps every action to its function.            *)
(***************************************************************************)

\* The tail is interrupted at the restart, so startup recovery would resume it without a
\* durable Stop record. Startup recovery also runs without a restart: in a new session when a
\* chat subscribes (AgentSession `subscribeChat`, `subscribeWorkspaceChat` in
\* src/node/orpc/routerSubscriptions.ts), and `StartupRecovery`
\* (src/node/services/startupRecovery.ts) reruns its check after a deferred check or a failed
\* read. The one startup pass covers these:
\* every rerun captures a new retry generation and reads the handle again, and a new session
\* reads the same disk state as one after a restart.
\*
\* turn holds because interruptWorkspaceTurn writes the handle before it abandons: a startup
\* recovery that read the handle earlier meets the abandon, which bumps its generation, and one
\* that reads it later refuses. turn fails when the handle is written after the stream stop,
\* when startup recovery skips the handle read or its generation check, when the abandon misses
\* a session in its startup recovery, or when the interrupt ends at once for a handle that
\* restart recovery settled.
\*
\* Left out, each with why that is safe or what covers it (quoted names are tests in
\* src/node/services/stopEndsAutoRetry.repro.test.ts unless another file is named):
\* - User sends after the Stop: a send re-enables auto-retry and retires the cancellation
\*   record, so a later retry is the user's choice.
\* - Other automatic turns: a goal's resume after a stream error, bash monitor wakes, queued
\*   sends, compaction follow-ups, and a sub-agent's startup recovery, which TaskService owns.
\* - Soft Stops (`soft: true`), policy compaction's own stream stop (`interruptForCompaction`,
\*   src/node/services/contextManagement/strategies/summarize.ts), session disposal, shutdown,
\*   and a second backend on the same `XUM_ROOT`.
\* - The first preference load from disk: the model starts with it loaded.
\* - A crash inside a Stop, and a second restart. A crash inside a turn interrupt keeps its
\*   handle, which it writes before it abandons or stops anything.
\* - A turn interrupt that rejects: a failed handle write (`upsertWorkspaceTurn`), a failed
\*   execution-mirror write after it (`updateAgentTaskExecutionState`), or a rejected row read
\*   in `latchUnlessSuperseded` (a throw, not an `Err`). The method-level finally drops the
\*   latch before anything is abandoned or stopped, so the interrupt fails and the turn keeps
\*   running and retrying; after a mirror failure only the next restart sees the stopped
\*   handle. "a failed handle write keeps the restart outcome's wake", "a rejected second read
\*   leaves no stop latch behind".
\* - A stream error handled without `activeStreamContext`: `handleStreamError` passes no
\*   admission count, so `handleStreamFailureForAutoRetry` reads `autoRetryStops` after the
\*   accounting awaits and misses a Stop during them.
\* - The startup abandon marker: ui and api rely on the opt-out and the cancellation record,
\*   turn on its handle.
\* - A tail whose retry row carries no workspace-turn metadata (`workspaceTurnMetadata`), on the
\*   row or, for a compaction row, on its follow-up: `startupWorkspaceTurnOutcome` reads no
\*   handle, so it checks for no Stop of that tail. "a restart after interrupting a turn whose
\*   tail is its automatic compaction does not resume it" pins the follow-up read.
\* - A tail whose handle is missing, corrupt or from a newer schema (`readWorkspaceTurnFile` in
\*   src/node/services/taskHandleStore.ts): `isWorkspaceTurnStopped` reads it as stopped, and
\*   its comment says why. "a restart after the owner of a stopped turn was removed does not
\*   resume the turn". A fork of such a workspace (`WorkspaceService.fork`) copies the chat
\*   with the tail's metadata but not the owner's handles, so its tail stays stopped too.
\* - A failed handle read: `startupWorkspaceTurnOutcome` returns `retryable`, and
\*   `StartupRecovery` retries a bounded number of times and never resumes a tail it could not
\*   read.
\* - A turn that restart recovery settled whose row retry no longer replays (the model's one
\*   tail always owns it). After a newer user message `isSupersededRestartInterrupt` ends the
\*   interrupt without a latch or an epoch bump. The interrupt reads the row before it latches
\*   and again under the latch; a send writes its row before its final admission, which the
\*   latch refuses, so a send never aborts. "interrupting a turn that restart recovery settled
\*   leaves a newer prompt's stream running", "a user's send that starts between a turn
\*   interrupt's first read and its latch keeps streaming", "a user's send during a turn
\*   interrupt's second read is refused, not aborted", "a user's send during a turn
\*   interrupt's handle write is refused, not aborted". Rows that retry skips, and a
\*   compaction request whose follow-up is the turn's (also a legacy `continueMessage` one),
\*   leave the turn the owner: "interrupting a turn that restart recovery settled stops it
\*   after $row", "a malformed compaction request in a restart-settled turn's history does not
\*   fail the interrupt", "interrupting a turn that restart recovery settled stops it when its
\*   history cannot be read".
\* - A handle in `error` status: `settledInterruptResult` refuses it, so `task_stop` reports an
\*   error and stops nothing. An `interrupted` handle with a supersede error ends the
\*   interrupt at once: "interrupting a superseded turn stays a no-op while its workspace still
\*   retries".
\* - A Stop, a manual Retry of the stopped tail, then a crash: the handle stays `interrupted`,
\*   so the next start does not resume the turn. "a crash after a manual retry of a stopped
\*   turn does not resume the turn".
\* - Three callers of `handleStreamFailureForAutoRetry` without steps here:
\*   `sendCompactionRequest` (a failed mid-stream compaction dispatch, which a turn or timeout
\*   latch refuses) and `settleRuntimeFailureWithoutErrorEvent` (a `runtime_not_ready` or
\*   `runtime_start_failed` failure without a pre-start error, as an emergency context-window
\*   rollover's `prepareContextRecovery` or `prepareRolloverRequest` produces; pre-start errors
\*   come from `finishWithPreStartError` in src/node/services/turnRequestBuilder.ts) pass the
\*   turn's `admissionAutoRetryStops`, pinned by "a Stop during the mid-stream compaction
\*   dispatch arms no retry" (src/node/services/agentSession.autoCompaction.test.ts) and "a
\*   Stop during an emergency rollover's runtime start arms no retry"
\*   (src/node/services/agentSession.pinnedBudget.test.ts). `handleTurnAbort` passes
\*   `aborted`, which RetryManager never schedules (`NON_RETRYABLE_STREAM_ERRORS` in
\*   src/common/utils/messages/retryEligibility.ts).
\* - Retries that should happen: the model checks safety only. reachability.cfg proves that a
\*   retry can start, but nothing here catches a retry the code refuses wrongly, such as an
\*   interrupt of a queued workspace turn that drops the running turn's retry ("interrupting a
\*   queued workspace turn leaves the running turn's retry armed").
EXTENDS Naturals

CONSTANTS
  StopKinds,  \* subset of {"ui", "api", "task", "turn", "timeout"}: the Stops that may happen
  MaxErrors,  \* provider errors the stream may raise
  MaxGen      \* bound on RetryManager.retryGeneration (state constraint)

VARIABLES
  stream,      \* "streaming" | "idle": a provider stream is registered for the turn
  policy,      \* handleStreamError of a failed stream: "none" | "accounting" | "checking" | "settling"
  pCap,        \* the generation handleStreamFailureForAutoRetry captured as isCurrent
  errors,      \* provider errors so far
  enabled,     \* RetryManager.enabled
  gen,         \* RetryManager.retryGeneration
  fiber,       \* RetryManager.retryFiber: "none" | "sleeping" (a backoff is pending)
  fGen,        \* scheduledGeneration of the sleeping fiber
  rpc,         \* the fired retry (retryActiveStream, resumeStream): "idle" | "routing" | "reading" | "deferring"
  rGen,        \* scheduledGeneration the fired retry checks (isCurrent, retrySignal)
  rStopGen,    \* the compactionStopGeneration resumeStream captured
  stopGen,     \* AgentSession.compactionStopGeneration
  latch,       \* TaskStopLatch.workspaceStopsInProgress count (AgentSession.isStopInProgress)
  stops,       \* AgentSession.autoRetryStops: abandonAutoRetry calls (task, turn, timeout Stops)
  pStops,      \* the admissionAutoRetryStops of the turn whose error policy runs
  sStops,      \* activeStreamContext.admissionAutoRetryStops of the current turn
  stop,        \* the Stop the user pressed: "none" or one of StopKinds
  spc,         \* the Stop's progress (see the Stop actions)
  optOut,      \* setAutoRetryEnabled(false) of a ui Stop: "none" | "loading" | "done"
  cancelDebt,  \* a ui/api Stop's compaction cancellation record: blocks automatic recovery
  resumed,          \* ghost: an auto-retry started a turn
  resumedAfterStop, \* ghost: an auto-retry started a turn after the Stop began
  handle,      \* the tail's workspace-turn handle on disk (task-handles): "running"; "stale", which
               \* restart recovery wrote (`interrupted` with an error); or "stopped", which a turn
               \* interrupt wrote (`interrupted` without an error)
  boot,        \* "first" | "restarted" | "recovering" | "scheduling" | "checking" | "recovered"
  sCap,        \* the retry generation that scheduleStartupAutoRetryIfNeeded captured
  hSeen        \* the handle state that scheduleStartupAutoRetryIfNeeded read

vars == <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
          stopGen, latch, stops, pStops, sStops, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop,
          handle, boot, sCap, hSeen>>

\* The variables of the restart, which the actions of one backend lifetime leave unchanged.
restartVars == <<handle, boot, sCap, hSeen>>
\* The startup recovery's own variables.
startupVars == <<boot, sCap, hSeen>>

Kinds == {"ui", "api", "task", "turn", "timeout"}

TypeOK ==
  /\ StopKinds \subseteq Kinds
  /\ stream \in {"streaming", "idle"}
  /\ policy \in {"none", "accounting", "checking", "settling"}
  /\ pCap \in Nat /\ errors \in 0..MaxErrors /\ enabled \in BOOLEAN /\ gen \in Nat
  /\ fiber \in {"none", "sleeping"} /\ fGen \in Nat
  /\ rpc \in {"idle", "routing", "reading", "deferring"} /\ rGen \in Nat /\ rStopGen \in Nat
  /\ stopGen \in Nat /\ latch \in Nat
  /\ stop \in {"none"} \cup Kinds
  /\ spc \in {"none", "stopping", "cleanup", "aborting", "awaitPolicy", "awaitOptOut",
              "awaitSettle", "turnWriting", "turnCleanup", "turnAborting", "turnReleasing",
              "timeoutStopping", "timeoutFailing", "done"}
  /\ optOut \in {"none", "loading", "done"} /\ cancelDebt \in BOOLEAN
  /\ stops \in Nat /\ pStops \in Nat /\ sStops \in Nat
  /\ resumed \in BOOLEAN /\ resumedAfterStop \in BOOLEAN
  /\ handle \in {"running", "stale", "stopped"} /\ hSeen \in BOOLEAN
  /\ boot \in {"first", "restarted", "recovering", "scheduling", "checking", "recovered"}
  /\ sCap \in Nat

\* The property.
StopEndsRetries == ~resumedAfterStop

\* Must FAIL (reachability.cfg): an auto-retry can start a turn at all, so a model
\* change that makes retries unreachable cannot pass StopEndsRetries vacuously.
NoRetryEverResumes == ~resumed

\* A sleeping fiber never coexists with a live fired retry (every schedule drops it).
OneRetryAtATime == fiber = "sleeping" => rpc = "idle"

\* AgentSession.isBusy: a stream or its completion policy still owns the turn.
Busy == stream = "streaming" \/ policy # "none"

Init ==
  /\ stream = "streaming" /\ policy = "none" /\ pCap = 0 /\ errors = 0
  /\ enabled = TRUE /\ gen = 0 /\ fiber = "none" /\ fGen = 0
  /\ rpc = "idle" /\ rGen = 0 /\ rStopGen = 0
  /\ stopGen = 0 /\ latch = 0 /\ stops = 0 /\ pStops = 0 /\ sStops = 0 /\ stop = "none" /\ spc = "none" /\ optOut = "none"
  /\ cancelDebt = FALSE /\ resumed = FALSE /\ resumedAfterStop = FALSE
  /\ handle = "running" /\ boot = "first" /\ sCap = 0 /\ hSeen = FALSE

(* Every retryGeneration bump makes a fired retry stale: from then on its gate *)
(* refuses and its reschedule is a no-op, so it changes nothing. The model     *)
(* drops it (rpc' = "idle") to keep the state space small.                     *)
BumpGen == gen' = gen + 1 /\ rpc' = "idle"

\* RetryManager.handleStreamFailure while enabled: interrupt the old fiber, fork a new one.
Schedule == BumpGen /\ fiber' = "sleeping" /\ fGen' = gen + 1

\* RetryManager.cancel (also abandon and setEnabled(false)).
CancelRetry == BumpGen /\ fiber' = "none" /\ UNCHANGED fGen

\* handleStreamFailureForAutoRetry's checks before retryManager.handleStreamFailure.
\* The code reads the cancellation record (compactionRecoveryBlocked) one await before
\* the other checks, and the model reads it at the last check. The outcome is the same:
\* a Stop that sets cancelDebt between the two reads also bumps gen in the same step, so
\* the code's capturedGen = gen check refuses too. It does not read the latch: an
\* interrupt of a queued workspace turn latches too, and must leave the running turn's
\* retry alone.
MayArm(capturedGen) == ~cancelDebt /\ capturedGen = gen /\ enabled
\* handleStreamError passes its turn's admissionAutoRetryStops: no abandonAutoRetry since
\* the failed turn's stream started.
PolicyMayArm == MayArm(pCap) /\ pStops = stops

-----------------------------------------------------------------------------
(* The stream and its error policy (agentSession.ts handleStreamError).      *)

\* The provider fails the stream; the coordinator runs handleStreamError.
StreamErrors ==
  /\ stream = "streaming" /\ errors < MaxErrors
  /\ stream' = "idle" /\ policy' = "accounting" /\ errors' = errors + 1 /\ pStops' = sStops
  /\ UNCHANGED <<pCap, enabled, gen, fiber, fGen, rpc, rGen, rStopGen, stopGen, latch, stops,
                 sStops, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop>>
  /\ UNCHANGED restartVars

\* restoreGoalAccountingSnapshot and chargeEvaluatorSpendToGoal resolve; the call to
\* handleStreamFailureForAutoRetry captures isCurrent and awaits compactionRecoveryBlocked.
PolicyCaptures ==
  /\ policy = "accounting"
  /\ policy' = "checking" /\ pCap' = gen
  /\ UNCHANGED <<stream, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen, stopGen,
                 latch, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* compactionRecoveryBlocked and the preference load resolve; MayArm, then
\* retryManager.handleStreamFailure.
PolicySchedules ==
  /\ policy = "checking"
  /\ policy' = "settling"
  /\ IF PolicyMayArm THEN Schedule ELSE UNCHANGED <<gen, fiber, fGen, rpc>>
  /\ UNCHANGED <<stream, pCap, errors, enabled, rGen, rStopGen, stopGen, latch, stop, spc,
                 optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* The rest of handleStreamError ends; the operation's settlement resolves. No retry path
\* changes the handle.
PolicySettles ==
  /\ policy = "settling"
  /\ policy' = "none"
  /\ UNCHANGED <<stream, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

-----------------------------------------------------------------------------
(* The retry (retryManager.ts scheduleRetry; agentSession.ts retryActiveStream *)
(* and resumeStream).                                                          *)

\* The backoff ends: the fiber's guards, onRetry, retryActiveStream's prefix and
\* resumeStream's prefix (retrySignal check, stopGeneration capture) up to its
\* applyAutoRoutedResume await.
RetryFires ==
  /\ fiber = "sleeping"
  /\ fiber' = "none"
  /\ IF fGen = gen /\ enabled
       THEN rpc' = "routing" /\ rGen' = fGen /\ rStopGen' = stopGen
       ELSE UNCHANGED <<rpc, rGen, rStopGen>>
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fGen, stopGen, latch, stop, spc,
                 optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* resumeStream's isBusy check: a busy turn returns started: false, and
\* retryActiveStream reschedules it ("retry_deferred_busy").
RetryRoutes ==
  /\ rpc = "routing"
  /\ rpc' = IF Busy THEN "deferring" ELSE "reading"
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rGen, rStopGen,
                 stopGen, latch, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* The history read, compactionRecoveryBlocked and the pricing gate resolve; the
\* synchronous gate (stopGeneration, retrySignal, isStopInProgress) and
\* coordinator.prepare("resume"). A refused resume goes back to rescheduling.
RetryGate ==
  /\ rpc = "reading"
  /\ IF ~cancelDebt /\ rGen = gen /\ rStopGen = stopGen /\ latch = 0
       THEN /\ stream' = "streaming" /\ rpc' = "idle" /\ sStops' = stops
            /\ resumed' = TRUE
            /\ resumedAfterStop' = (resumedAfterStop \/ stop # "none")
       ELSE /\ rpc' = "deferring"
            /\ UNCHANGED <<stream, resumed, resumedAfterStop, sStops>>
  /\ UNCHANGED <<policy, pCap, errors, enabled, gen, fiber, fGen, rGen, rStopGen, stopGen,
                 latch, stop, spc, optOut, cancelDebt, stops, pStops>>
  /\ UNCHANGED restartVars

\* retryActiveStream's handleStreamFailureForAutoRetry(..., isCurrent).
RetryReschedules ==
  /\ rpc = "deferring"
  /\ IF MayArm(rGen) THEN Schedule ELSE rpc' = "idle" /\ UNCHANGED <<gen, fiber, fGen>>
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, rGen, rStopGen, stopGen, latch, stop,
                 spc, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

-----------------------------------------------------------------------------
(* The Stop. ui and api: workspaceService.ts interruptStream, then          *)
(* agentSession.ts interruptStream. task: taskStopLatch.ts beginWorkspaceStop *)
(* and runWorkspaceStopCleanup. turn: workspaceTurnManager.ts               *)
(* interruptWorkspaceTurn. timeout: taskService.ts failAgentTaskForHardTimeout. *)

\* The synchronous prefix of each Stop.
\* ui, api: latchHardInterruptCascade, the start of the ui opt-out (disableAutoRetry),
\*   cancelCompaction (stopGeneration + 1, and compactionCancellation.cancel installs the
\*   record that blocks automatic recovery until a user send replaces it) and
\*   retryManager.abandon("user_interrupt"), which is not abandonAutoRetry (stops stays).
\* task: beginWorkspaceStop's latch (Phase A).
\* turn: interruptWorkspaceTurn reads which row a retry replays, latches under the
\*   publication lock, then reads that row again and writes the handle (TurnWrites). The
\*   model's one tail is the turn's, so the reads always let the Stop go on. A queued handle latches too but owns no turn and
\*   abandons nothing; it is not modeled (MayArm ignores the latch).
\* timeout: failAgentTaskForHardTimeout's clearQueue and abandonAutoRetry.
StopBegins(k) ==
  /\ stop = "none"
  /\ stop' = k
  /\ CASE k \in {"ui", "api"} ->
            /\ latch' = latch + 1
            /\ stopGen' = stopGen + 1 /\ cancelDebt' = TRUE
            /\ CancelRetry
            /\ optOut' = IF k = "ui" THEN "loading" ELSE "none"
            /\ spc' = "stopping"
            /\ UNCHANGED stops
       [] k = "task" ->
            /\ latch' = latch + 1 /\ UNCHANGED stops
            /\ spc' = "cleanup"
            /\ UNCHANGED <<stopGen, cancelDebt, gen, fiber, fGen, rpc, optOut>>
       [] k = "turn" ->
            /\ latch' = latch + 1 /\ UNCHANGED stops
            /\ spc' = "turnWriting"
            /\ UNCHANGED <<stopGen, cancelDebt, gen, fiber, fGen, rpc, optOut>>
       [] k = "timeout" ->
            /\ CancelRetry
            /\ spc' = "timeoutStopping"
            /\ stops' = stops + 1
            /\ UNCHANGED <<latch, stopGen, cancelDebt, optOut>>
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, rGen, rStopGen, pStops, sStops, resumed,
                 resumedAfterStop>>
  /\ UNCHANGED restartVars

\* turn: after the row read and the publication lock's ownership check, upsertWorkspaceTurn
\* writes the handle `interrupted` without an error.
TurnWrites ==
  /\ spc = "turnWriting"
  /\ spc' = "turnCleanup" /\ handle' = "stopped"
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, optOut, cancelDebt, resumed,
                 resumedAfterStop>>
  /\ UNCHANGED startupVars

\* task, Phase B: clearQueue and workspaceService.abandonAutoRetry.
TaskCleanupAbandons ==
  /\ spc = "cleanup"
  /\ spc' = "aborting"
  /\ CancelRetry /\ stops' = stops + 1
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, rGen, rStopGen, stopGen, latch, stop,
                 optOut, cancelDebt, resumed, resumedAfterStop, pStops, sStops>>
  /\ UNCHANGED restartVars

\* turn: after the publication lock and the execution-state awaits, abandonAutoRetry for a
\* handle that owns the running turn (shouldStopStream), right before its stream stop.
TurnAbandons ==
  /\ spc = "turnCleanup"
  /\ spc' = "turnAborting"
  /\ CancelRetry /\ stops' = stops + 1
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, rGen, rStopGen, stopGen, latch, stop,
                 optOut, cancelDebt, resumed, resumedAfterStop, pStops, sStops>>
  /\ UNCHANGED restartVars

\* streamManager.stopStream (ui, api) or aiService.stopStream (task, turn, timeout) aborts
\* a live stream.
StopAbortsStream ==
  /\ spc \in {"stopping", "aborting", "turnAborting", "timeoutStopping"}
  /\ stream' = "idle"
  /\ spc' = CASE spc = "stopping" -> "awaitPolicy"
              [] spc = "aborting" -> "awaitSettle"
              [] spc = "turnAborting" -> "turnReleasing"
              [] spc = "timeoutStopping" -> "timeoutFailing"
  /\ UNCHANGED <<policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, optOut, cancelDebt, resumed, resumedAfterStop>>
  /\ UNCHANGED restartVars

\* turn: the method-level finally releases the latch after the stream stop and the
\* cleanup. It does not wait for an error policy that is still running.
TurnStopReleases ==
  /\ spc = "turnReleasing"
  /\ spc' = "done" /\ latch' = latch - 1
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, stops, pStops, sStops, stop, optOut, cancelDebt, resumed, resumedAfterStop>>
  /\ UNCHANGED restartVars

\* timeout: failAgentTaskTerminally. Live work (a turn generation) gets a stop record,
\* which latches and runs the task cleanup; an idle task gets none. The code awaits the
\* TaskService mutex between the sample and beginWorkspaceStop; the model takes both in
\* one step, because the timeout's abandon already bumped gen and stops before it.
TimeoutFails ==
  /\ spc = "timeoutFailing"
  /\ IF Busy
       THEN /\ spc' = "cleanup" /\ latch' = latch + 1
       ELSE /\ spc' = "done" /\ UNCHANGED latch
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, stops, pStops, sStops, stop, optOut, cancelDebt, resumed,
                 resumedAfterStop>>
  /\ UNCHANGED restartVars

\* ui, api: interruptedPolicy, the settlement of the operation the Stop captured.
StopJoinsPolicy ==
  /\ spc = "awaitPolicy" /\ policy = "none"
  /\ spc' = "awaitOptOut"
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stop, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* ui, api: the opt-out is joined, then the finally releases the latch.
StopReleases ==
  /\ spc = "awaitOptOut" /\ optOut \in {"none", "done"}
  /\ spc' = "done" /\ latch' = latch - 1
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, stop, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* ui: applyAutoRetryEnabled(false) after its preference load: setEnabled(false), cancel.
OptOutApplies ==
  /\ optOut = "loading"
  /\ optOut' = "done" /\ enabled' = FALSE
  /\ CancelRetry
  /\ UNCHANGED <<stream, policy, pCap, errors, rGen, rStopGen, stopGen, latch, stop, spc,
                 cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

\* task: the stop record releases once the captured turn settled and the cleanup ended.
TaskStopReleases ==
  /\ spc = "awaitSettle" /\ ~Busy
  /\ spc' = "done" /\ latch' = latch - 1
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, stop, optOut, cancelDebt, resumed, resumedAfterStop, stops, pStops, sStops>>
  /\ UNCHANGED restartVars

-----------------------------------------------------------------------------
(* The restart: the backend exits while no Stop is in progress, and a new   *)
(* one runs startup recovery (workspaceService.ts initialize, agentSession.ts *)
(* runStartupRecovery, scheduleStartupAutoRetryIfNeeded). The Stop can come *)
(* before the restart or during that recovery.                              *)

\* Every in-memory state is gone. What is on disk stays: the ui opt-out (enabled), the
\* cancellation record (cancelDebt) and the workspace-turn handle. A crash inside a Stop
\* is out of scope.
Restart ==
  /\ boot = "first" /\ spc \in {"none", "done"}
  /\ boot' = "restarted"
  /\ stream' = "idle" /\ policy' = "none" /\ fiber' = "none" /\ rpc' = "idle" /\ latch' = 0
  /\ enabled' = (optOut # "done")
  /\ UNCHANGED <<pCap, errors, gen, fGen, rGen, rStopGen, stopGen, stops, pStops, sStops, stop,
                 spc, optOut, cancelDebt, resumed, resumedAfterStop, handle, sCap, hSeen>>

\* The workspace is a sub-agent: runStartupRecovery skips it (TaskService owns its recovery).
SubAgent == StopKinds \cap {"task", "timeout"} # {}

\* runStartupRecovery awaits the metadata read and the earlier recovery steps (compaction
\* recovery, follow-ups).
StartupBegins ==
  /\ boot = "restarted"
  /\ boot' = "recovering"
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, spc, optOut, cancelDebt, resumed,
                 resumedAfterStop, handle, sCap, hSeen>>

\* scheduleStartupAutoRetryIfNeeded awaits the cancellation record, captures the retry
\* generation, then awaits the preference and the tail read.
StartupSchedules ==
  /\ boot = "recovering"
  /\ boot' = "scheduling" /\ sCap' = gen
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, spc, optOut, cancelDebt, resumed,
                 resumedAfterStop, handle, hSeen>>

\* The tail's workspace-turn handle read (isWorkspaceTurnStopped) resolves; the derivation and
\* handleStreamFailureForAutoRetry's reads follow.
StartupReads ==
  /\ boot = "scheduling"
  /\ boot' = "checking" /\ hSeen' = (handle = "stopped")
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, spc, optOut, cancelDebt, resumed,
                 resumedAfterStop, handle, sCap>>

\* The scheduler stops at the cancellation record, the opt-out or a stopped handle; its
\* handleStreamFailureForAutoRetry refuses a moved generation, and otherwise arms a retry of
\* the interrupted tail.
StartupArms ==
  /\ boot = "checking"
  /\ boot' = "recovered"
  /\ IF SubAgent \/ cancelDebt \/ ~enabled \/ hSeen \/ sCap # gen
       THEN UNCHANGED <<gen, fiber, fGen, rpc>>
       ELSE Schedule
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, rGen, rStopGen, stopGen, latch, stops,
                 pStops, sStops, stop, spc, optOut, cancelDebt, resumed, resumedAfterStop, handle,
                 sCap, hSeen>>

\* Restart recovery (settleStaleWorkspaceTurn, from the startup stale-turn sweep or any
\* active-turn scan) finds nothing of the turn live and writes the handle `interrupted` with
\* an error. Nobody stopped the turn: startup recovery still resumes it. Startup recovery
\* arms its retry only in StartupArms, so a sweep can settle the turn while that recovery
\* runs. Only a turn Stop reads the difference, so the other configs skip this step.
StaleSettles ==
  /\ "turn" \in StopKinds
  /\ handle = "running" /\ ~Busy /\ fiber = "none" /\ rpc = "idle"
  /\ handle' = "stale"
  /\ UNCHANGED <<stream, policy, pCap, errors, enabled, gen, fiber, fGen, rpc, rGen, rStopGen,
                 stopGen, latch, stops, pStops, sStops, stop, spc, optOut, cancelDebt, resumed,
                 resumedAfterStop, boot, sCap, hSeen>>

-----------------------------------------------------------------------------

\* Nothing is left to happen: no backoff, no fired retry, no policy, no Stop in progress.
Settled ==
  /\ fiber = "none" /\ rpc = "idle" /\ policy = "none" /\ spc \in {"none", "done"}
  /\ UNCHANGED vars

Next ==
  \/ StreamErrors \/ PolicyCaptures \/ PolicySchedules \/ PolicySettles
  \/ RetryFires \/ RetryRoutes \/ RetryGate \/ RetryReschedules
  \/ \E k \in StopKinds : StopBegins(k)
  \/ TaskCleanupAbandons \/ StopAbortsStream \/ StopJoinsPolicy \/ StopReleases
  \/ OptOutApplies \/ TaskStopReleases \/ TurnWrites \/ TurnAbandons \/ TurnStopReleases
  \/ TimeoutFails \/ Restart \/ StartupBegins \/ StartupSchedules \/ StartupReads
  \/ StartupArms \/ StaleSettles
  \/ Settled

Spec == Init /\ [][Next]_vars

Bounded == gen <= MaxGen
=============================================================================
