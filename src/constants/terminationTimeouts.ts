export const TASK_TERMINATION_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
export const TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS = 20 * 1000;
/**
 * Bounds one teardown's WHOLE unlocked cleanup phase (every descendant's clearQueue + stopStream
 * raced concurrently), so a cascade costs at most this, not descendants × per-child timeout.
 */
export const TASK_TERMINATION_STOP_STREAM_AGGREGATE_TIMEOUT_MS =
  2 * TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS;
/**
 * How long a wait for a delegated agent's report lasts when its caller names no bound: a
 * sub-agent's (TaskService.waitForAgentReport) and a workflow step's on a workspace turn.
 */
export const AGENT_REPORT_WAIT_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** Bounds cancellable reservation stages, not entered checkpoint/config writes. */
export const WORKFLOW_AGENT_RESERVATION_TIMEOUT_MS = 10 * 60 * 1000;
/** Report a stalled reservation's stage once without adding a polling scheduler. */
export const TASK_CREATE_WAIT_WARNING_MS = 30 * 1000;
/** Resume must release its workflow lease rather than wait indefinitely for old cleanup. */
export const WORKFLOW_ATTEMPT_SETTLEMENT_TIMEOUT_MS =
  TASK_TERMINATION_STOP_STREAM_AGGREGATE_TIMEOUT_MS;
export const TASK_TERMINATION_WORKSPACE_REMOVE_TIMEOUT_MS = 2 * 60 * 1000;
export const WORKTREE_DELETE_GIT_TIMEOUT_MS = 60 * 1000;

/**
 * Bounds the best-effort `git fetch origin <trunk>` of a local worktree creation (before the
 * worktree is added, or before the checkout of one whose files are populated after it is
 * announced). A Git credential helper (for example Coder's askpass waiting on missing external
 * auth) can block the fetch indefinitely; after this deadline creation continues from the refs
 * it already has.
 */
export const WORKTREE_CREATE_FETCH_TIMEOUT_MS = 15 * 1000;

/**
 * Freshness contract of that fetch. A worktree creation runs `git fetch origin <branch>` unless a
 * fetch of the same branch from the same repository and origin URL is still running, or got an
 * answer from origin (the branch, or that origin has no such branch) less than this long ago;
 * then it uses that fetch. Creations that wait on a fetch that fails or times out share the
 * failure and fall back to local refs, but the next creation fetches again. Reuse never extends the window, so a later burst fetches again. Each creation
 * still reads the local and origin refs itself, so the parent's unpushed commits win.
 */
export const WORKTREE_CREATE_FETCH_REUSE_MS = 10 * 1000;

/**
 * Bounds the backend's naming of a worktree workspace created before its name existed: the init
 * hook waits for the name to rename the branch, so a slow or unreachable naming model must not
 * hold setup longer than an origin fetch can.
 */
export const WORKSPACE_NAME_GENERATION_TIMEOUT_MS = 15 * 1000;

/**
 * Bounds backup Git calls that can hang on a blackholed remote, while leaving room for a
 * slow initial clone.
 */
export const BACKUP_GIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Bounds the app Effect runtime's scope close, the last step of
 * `ServiceContainer.dispose()`. Must stay well inside the 5 s quit budgets that
 * `desktop/main.ts` and `cli/server.ts` race the whole dispose against.
 */
export const APP_RUNTIME_DISPOSE_TIMEOUT_MS = 2 * 1000;

/**
 * Bounds the early `AppFiberScope` close in `ServiceContainer.dispose()`
 * (interrupt + await of supervised fibers). Together with the runtime dispose
 * bound this fits inside the same 5 s quit budgets.
 */
export const APP_FIBER_SCOPE_CLOSE_TIMEOUT_MS = 2 * 1000;

/**
 * Bounds how long `ServiceContainer.dispose()` waits for in-flight background
 * startup housekeeping (server mode) to reach its cancellation checkpoint before
 * tearing down the services it uses. Sized to leave the two bounds above room
 * inside the same 5 s quit budgets.
 */
export const STARTUP_HOUSEKEEPING_JOIN_TIMEOUT_MS = 500;

/**
 * Bounds how long `ServiceContainer.dispose()` waits to write open session tapes (experiment
 * `sessionTapes`, off by default) so a normal quit keeps them. Resolves at once when nothing is
 * being recorded. Sized to fit the same 5 s quit budgets with the bounds above.
 */
export const SESSION_TAPE_FLUSH_TIMEOUT_MS = 1000;

/**
 * Outer budget the `xum server` and ACP roots give the whole
 * `ServiceContainer.dispose()` — the SIGTERM cleanup and the dispose after a
 * failed startup; `desktop/main.ts` races its before-quit dispose against the
 * same 5 s. The bounded steps above are sized to fit inside it.
 */
export const SERVICE_TEARDOWN_BUDGET_MS = 5 * 1000;

/**
 * Bounds each hard startup step of `ServiceContainer.initializeCore()` on the app
 * runtime's clock. A step that has not settled by then fails startup with a
 * `StartupStepTimeoutError` through the same exit path as a throwing step
 * (desktop "Startup Failed" dialog, `xum server`/ACP log-and-exit after the
 * bounded `dispose()`), instead of pinning the splash screen or the listener
 * bind forever. Deliberately generous — a false timeout turns a slow-but-fine
 * start into a crash: sandbox cold starts measured ≤ 60 ms for the slowest core
 * step (`taskService.recoverInterruptedTasks`, which scales with the number of
 * active agent tasks, not with deployment size), so this is ≥ 1000× the observed
 * maximum and still above the policy service's own 10 s fetch timeout.
 */
export const STARTUP_STEP_TIMEOUT_MS = 60 * 1000;
