import { randomUUID } from "node:crypto";
import { EventEmitter } from "events";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import type { Config } from "@/node/config";
import { EventStore } from "@/node/utils/eventStore";
import type { WorkspaceInitEvent } from "@/common/orpc/types";
import { log } from "@/node/services/log";
import { INIT_HOOK_MAX_LINES } from "@/common/constants/toolLimits";
import { getErrorMessage } from "@/common/utils/errors";
import { clamp } from "@/common/utils/clamp";
import { UnsanitizedTaskCheckoutError } from "@/node/services/unsanitizedTaskCheckout";
import { initRecordLockDir } from "@/node/services/workspaceUseLeases";
import { hasErrorCode } from "@/node/services/tools/skillFileUtils";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";

/**
 * Output line with timestamp for replay timing.
 */
export interface TimedLine {
  line: string;
  isError: boolean; // true if from stderr
  step?: true;
  timestamp: number;
}

/**
 * Persisted state for init hooks.
 * Stored in ~/.xum/sessions/{workspaceId}/init-status.json
 */
export interface InitStatus {
  status: "running" | "success" | "error";
  /** Phase of initialization (optional for backwards compat with persisted data). */
  phase?: "runtime_setup" | "init_hook";
  hookPath: string;
  startTime: number;
  /** Timestamp when init hook started (used for timeout calculations). */
  hookStartTime?: number;
  lines: TimedLine[];
  exitCode: number | null;
  endTime: number | null; // When init-end event occurred
  /** Number of lines dropped from middle when output exceeded INIT_HOOK_MAX_LINES */
  truncatedLines?: number;
}

/**
 * In-memory state for active init hooks.
 * Currently identical to InitStatus, but kept separate for future extension.
 */
type InitHookState = InitStatus;

/** Renewal cadence for the lock kit only, as for the use leases: no build reclaims these by age. */
const INIT_RECORD_LOCK_STALE_MS = 5 * 60 * 1000;

/**
 * #4918: this backend may still write a workspace's init record. Its lock is held from before
 * startInit's "running" write until endInit's final write landed (or clearInMemoryState), so
 * another backend's replay never judges a record its owner can still write. The init use lease
 * does not cover that: it is taken after startInit and released before the final write lands.
 */
interface InitRecordClaim {
  /** The record lock's release, or null when it could not be taken (replay then judges as before). */
  lock: Promise<(() => Promise<void>) | null>;
}

/** Appended when replay finds a creation record that no live init owns (the app exited mid-way). */
const INTERRUPTED_INIT_LINE =
  "Workspace creation was interrupted: Xum exited before it finished. Check the checkout before using it, or recreate the workspace.";

/**
 * InitStateManager - Manages init hook lifecycle with persistence and replay.
 *
 * Uses EventStore abstraction for state management:
 * - In-memory Map for active init hooks (via EventStore)
 * - Disk persistence to init-status.json for replay across page reloads
 * - EventEmitter for streaming events to AgentSession
 * - Permanent storage (never auto-deleted, unlike stream partials)
 *
 * Key differences from StreamManager:
 * - Simpler state machine (running → success/error, no abort)
 * - No throttling (init hooks emit discrete lines, not streaming tokens)
 * - Permanent persistence (init logs kept forever as workspace metadata)
 *
 * Lifecycle:
 * 1. startInit() - Create in-memory state, emit init-start, create completion promise
 * 2. appendOutput() - Accumulate lines, emit init-output
 * 3. endInit() - Finalize state, write to disk, emit init-end, resolve promise
 * 4. State remains in memory until cleared or process restart
 * 5. replayInit() - Re-emit events from in-memory or disk state (via EventStore)
 *
 * Waiting: Tools use waitForInit() which returns a promise that resolves when
 * init completes. This promise is stored in initPromises map and resolved by
 * endInit(). No event listeners needed, eliminating race conditions.
 */
export class InitStateManager extends EventEmitter {
  private readonly store: EventStore<InitHookState, WorkspaceInitEvent & { workspaceId: string }>;

  /**
   * Promise-based completion tracking for running inits.
   * Each running init has a promise that resolves when endInit() is called.
   * Multiple tools can await the same promise without race conditions.
   */
  private readonly initPromises = new Map<
    string,
    {
      promise: Promise<void>;
      resolve: () => void;
      reject: (error: Error) => void;
      hookPhasePromise: Promise<void>;
      resolveHookPhase: () => void;
      /** runWhenCheckoutReady steps not started yet, and the settlement of the started ones. */
      checkoutSteps: Array<() => Promise<void>>;
      checkoutStepsSettled: Promise<void>;
      /** endInit began: it starts no step after its first start, so none is accepted. */
      ending: boolean;
    }
  >();

  /**
   * Task checkouts whose launch sanitize failed (#4674). Terminal for the task id: removal may
   * leave the checkout behind, so clearInMemoryState keeps it; a retained row's persisted marker
   * covers restarts. MCP discovery and turns check it after waitForInit, which itself never
   * throws (tools and inspection proceed).
   */
  private readonly unsanitizedCheckouts = new Set<string>();

  /** Names this backend's init-record lock files (#4918). */
  private readonly recordLockToken = randomUUID();
  private readonly recordClaims = new Map<string, InitRecordClaim>();
  /** Record-lock releases in flight: a restarted init takes the lock again only after them. */
  private readonly recordReleases = new Map<string, Promise<void>>();

  /**
   * `locks` takes the init lease probe, the init-record lock, its probe and the write barrier
   * (phase 4: SessionLocks). The app keeps the Node default (core.ts).
   */
  constructor(
    private readonly config: Config,
    private readonly locks: SessionLocks = nodeSessionLocks
  ) {
    super();
    // No listener cap, for the same reason as AIService: each live AgentSession adds one
    // listener per init event, so the count tracks live sessions, not a leak.
    this.setMaxListeners(0);
    this.store = new EventStore(
      config,
      "init-status.json",
      (state) => this.serializeInitEvents(state),
      (event) => this.emit(event.type, event),
      // The same locks as the record claim: releaseRecordClaim drains this store's FIFO.
      this.locks,
      "InitStateManager"
    );
  }

  /**
   * Serialize InitHookState into array of events for replay.
   * Used by EventStore.replay() to reconstruct the event stream.
   */
  private serializeInitEvents(
    state: InitHookState & { workspaceId?: string }
  ): Array<WorkspaceInitEvent & { workspaceId: string }> {
    const events: Array<WorkspaceInitEvent & { workspaceId: string }> = [];
    const workspaceId = state.workspaceId ?? "unknown";

    // Emit init-start
    events.push({
      type: "init-start",
      workspaceId,
      hookPath: state.hookPath,
      timestamp: state.startTime,
      replay: true,
      ...(state.exitCode !== null
        ? { completed: { exitCode: state.exitCode, endTime: state.endTime ?? state.startTime } }
        : {}),
    });

    // Emit init-output for each accumulated line with original timestamps
    // Defensive: state.lines could be undefined from old persisted data
    let lines = state.lines ?? [];
    let truncatedLines = state.truncatedLines ?? 0;

    // Truncate old persisted data that exceeded the limit (backwards compat)
    if (lines.length > INIT_HOOK_MAX_LINES) {
      const excessLines = lines.length - INIT_HOOK_MAX_LINES;
      lines = lines.slice(-INIT_HOOK_MAX_LINES); // Keep tail
      truncatedLines += excessLines;
      log.info(
        `[InitStateManager] Truncated ${excessLines} lines from old persisted data for ${workspaceId}`
      );
    }

    for (const [index, timedLine] of lines.entries()) {
      // Skip malformed entries (missing required fields)
      if (typeof timedLine.line !== "string" || typeof timedLine.timestamp !== "number") {
        log.warn(`[InitStateManager] Skipping malformed init-output:`, timedLine);
        continue;
      }
      events.push({
        type: "init-output",
        workspaceId,
        line: timedLine.line,
        isError: timedLine.isError,
        step: timedLine.step ? true : undefined,
        timestamp: timedLine.timestamp, // Use original timestamp for replay
        lineNumber: truncatedLines + index,
        replay: true,
      });
    }

    // Emit init-end (only if completed)
    if (state.exitCode !== null) {
      events.push({
        type: "init-end",
        workspaceId,
        exitCode: state.exitCode,
        timestamp: state.endTime ?? state.startTime,
        replay: true,
        // Include truncation info so frontend can show indicator
        ...(truncatedLines ? { truncatedLines } : {}),
      });
    }

    return events;
  }

  /**
   * Start tracking a new init hook execution.
   * Creates in-memory state, completion promise, and emits init-start event.
   */
  startInit(workspaceId: string, hookPath: string): void {
    const startTime = Date.now();

    const state: InitHookState = {
      status: "running",
      phase: "runtime_setup",
      hookPath,
      startTime,
      lines: [],
      exitCode: null,
      endTime: null,
    };

    this.store.setState(workspaceId, state);
    // Persisted while running so an app exit mid-creation leaves a record for replayInit to
    // finalize; per-workspace writes are serialized, so endInit's later write lands after it.
    // #4918: the write lands only once this backend's record lock is held, so no replay judges
    // the record before then. A restarted init keeps the lock.
    const lock = this.recordClaims.get(workspaceId)?.lock ?? this.acquireRecordLock(workspaceId);
    this.recordClaims.set(workspaceId, { lock });
    void this.store.persist(
      workspaceId,
      { ...state, lines: [] },
      {
        beforeWrite: () => lock.then(() => undefined),
        shouldWrite: () => this.store.getState(workspaceId) === state,
      }
    );

    // Create completion promise for this init
    // This allows multiple tools to await the same init without event listeners
    let resolve: () => void;
    let reject: (error: Error) => void;
    let resolveHookPhase: () => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Prevent unhandled rejections if a workspace is deleted before any waiters attach.
    promise.catch(() => undefined);
    const hookPhasePromise = new Promise<void>((res) => {
      resolveHookPhase = res;
    });

    this.initPromises.set(workspaceId, {
      promise,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      resolve: resolve!,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      reject: reject!,
      hookPhasePromise,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      resolveHookPhase: resolveHookPhase!,
      checkoutSteps: [],
      checkoutStepsSettled: Promise.resolve(),
      ending: false,
    });

    log.debug(`Init hook started for workspace ${workspaceId}: ${hookPath}`);

    // Emit init-start event
    this.emit("init-start", {
      type: "init-start",
      workspaceId,
      hookPath,
      timestamp: startTime,
    } satisfies WorkspaceInitEvent & { workspaceId: string });
  }

  /**
   * Signal that the .xum/init hook is starting.
   * This marks the transition from runtime provisioning to hook execution so
   * waitForInit() can start the 5-minute timeout at the right time.
   */
  enterHookPhase(workspaceId: string): void {
    const state = this.store.getState(workspaceId);
    if (state?.status !== "running") {
      return;
    }

    if ((state.phase ?? "runtime_setup") === "init_hook") {
      return;
    }

    state.phase = "init_hook";
    state.hookStartTime = Date.now();

    const promiseEntry = this.initPromises.get(workspaceId);
    if (promiseEntry != null) this.startCheckoutSteps(promiseEntry);
    promiseEntry?.resolveHookPhase();
  }

  /**
   * Runs `step` once the workspace's checkout exists (its init reaches the hook phase, or ends) and
   * holds every waitForInit caller until the step settles. SSH and Docker make the checkout inside
   * the init that create() started, so a step that must read it first (a delegated turn's patch
   * base) waits here. False when no init is running or it is ending (endInit began, and runs no
   * step registered after that): the checkout is as ready as it will get, and the caller runs the
   * step itself.
   */
  runWhenCheckoutReady(workspaceId: string, step: () => Promise<void>): boolean {
    const state = this.store.getState(workspaceId);
    const promiseEntry = this.initPromises.get(workspaceId);
    if (state?.status !== "running" || promiseEntry == null || promiseEntry.ending) return false;
    promiseEntry.checkoutSteps.push(step);
    if (state.phase === "init_hook") this.startCheckoutSteps(promiseEntry);
    return true;
  }

  private startCheckoutSteps(promiseEntry: {
    checkoutSteps: Array<() => Promise<void>>;
    checkoutStepsSettled: Promise<void>;
  }): void {
    const steps = promiseEntry.checkoutSteps.splice(0);
    if (steps.length === 0) return;
    const started = steps.map((step) =>
      step().catch((error: unknown) => {
        log.warn("Init checkout step failed", { error: getErrorMessage(error) });
      })
    );
    promiseEntry.checkoutStepsSettled = Promise.all([
      promiseEntry.checkoutStepsSettled,
      ...started,
    ]).then(() => undefined);
  }

  /**
   * Append output line from init hook.
   * Accumulates in state (with truncation for long output) and emits init-output event.
   *
   * Truncation strategy: Keep only the most recent INIT_HOOK_MAX_LINES lines (tail).
   * Older lines are dropped to prevent OOM with large rsync/build output.
   */
  appendOutput(workspaceId: string, line: string, isError: boolean, step = false): void {
    const state = this.store.getState(workspaceId);

    if (!state) {
      log.error(`appendOutput called for workspace ${workspaceId} with no active init state`);
      return;
    }

    const timestamp = Date.now();
    const lineNumber = (state.truncatedLines ?? 0) + state.lines.length;
    const timedLine: TimedLine = { line, isError, timestamp, step: step || undefined };

    // Truncation: keep only the most recent MAX_LINES
    if (state.lines.length >= INIT_HOOK_MAX_LINES) {
      state.lines.shift(); // Drop oldest line
      state.truncatedLines = (state.truncatedLines ?? 0) + 1;
    }
    state.lines.push(timedLine);

    // Emit init-output event (always emit for live streaming, even if truncated from storage)
    this.emit("init-output", {
      type: "init-output",
      workspaceId,
      ...timedLine,
      lineNumber,
    } satisfies WorkspaceInitEvent & { workspaceId: string });
  }

  reportProgress(workspaceId: string, label: string, percent: number): void {
    if (this.store.getState(workspaceId)?.status !== "running" || !Number.isFinite(percent)) {
      return;
    }

    // Transient progress must not fill the durable init log or reappear on replay.
    this.emit("init-progress", {
      type: "init-progress",
      workspaceId,
      label,
      percent: clamp(Math.round(percent), 0, 100),
      timestamp: Date.now(),
    } satisfies WorkspaceInitEvent & { workspaceId: string });
  }

  /**
   * Finalize init hook execution.
   * Updates state, persists to disk, emits init-end event, and resolves completion promise.
   *
   * IMPORTANT: We persist BEFORE updating in-memory exitCode to prevent a race condition
   * where replay() sees exitCode !== null but the file doesn't exist yet. This ensures
   * the invariant: if init-end is visible (live or replay), the file MUST exist.
   */
  async endInit(workspaceId: string, exitCode: number): Promise<void> {
    const state = this.store.getState(workspaceId);

    if (!state) {
      log.error(`endInit called for workspace ${workspaceId} with no active init state`);
      return;
    }
    // Waiters see the init running until the steps that read its checkout settle.
    const pendingEntry = this.initPromises.get(workspaceId);
    if (pendingEntry != null) {
      pendingEntry.ending = true;
      this.startCheckoutSteps(pendingEntry);
      await pendingEntry.checkoutStepsSettled;
      // Removal cleared this init meanwhile.
      if (this.store.getState(workspaceId) !== state) return;
    }

    const endTime = Date.now();
    const finalStatus = exitCode === 0 ? "success" : "error";

    // Create complete state for persistence (don't mutate in-memory state yet)
    const stateToPerist: InitHookState = {
      ...state,
      status: finalStatus,
      exitCode,
      endTime,
    };

    // Persist FIRST - ensures file exists before in-memory state shows completion
    const claim = this.recordClaims.get(workspaceId);
    const persisted = await this.store.persist(workspaceId, stateToPerist, {
      // If WorkspaceService.remove() cleared init state, do not recreate ~/.xum/sessions/<id>/
      shouldWrite: () => this.store.hasState(workspaceId),
    });
    // #4918: the final status landed, so another backend's replay may judge the record now. A
    // failed write leaves it saying "running": keep the lock (fail closed) until the state is
    // cleared or this process exits, so no replay records this init as interrupted.
    if (persisted) await this.releaseRecordClaim(workspaceId, claim);

    // NOW update in-memory state (replay will now see file exists)
    state.status = finalStatus;
    state.exitCode = exitCode;
    state.endTime = endTime;

    log.info(
      `Init hook ${state.status} for workspace ${workspaceId} (exit code ${exitCode}, duration ${endTime - state.startTime}ms)`
    );

    // Emit init-end event
    this.emit("init-end", {
      type: "init-end",
      workspaceId,
      exitCode,
      timestamp: endTime,
      // Include truncation info so frontend can show indicator
      ...(state.truncatedLines ? { truncatedLines: state.truncatedLines } : {}),
    } satisfies WorkspaceInitEvent & { workspaceId: string });

    // Resolve completion promise for waiting tools
    const promiseEntry = this.initPromises.get(workspaceId);
    if (promiseEntry) {
      promiseEntry.resolve();
      this.initPromises.delete(workspaceId);
    }

    // Keep state in memory for replay (unlike streams which delete immediately)
  }

  /**
   * Get current in-memory init state for a workspace.
   * Returns undefined if no init state exists.
   */
  getInitState(workspaceId: string): InitHookState | undefined {
    return this.store.getState(workspaceId);
  }

  /**
   * Workspaces whose init is still running in memory. endInit turns the in-memory status final
   * only after the status write lands, so these are exactly the inits a restart would replay
   * as interrupted.
   */
  runningInitWorkspaceIds(): string[] {
    return this.store
      .getActiveWorkspaceIds()
      .filter((workspaceId) => this.store.getState(workspaceId)?.status === "running");
  }

  /**
   * Read persisted init status from disk.
   * Returns null if no status file exists.
   */
  async readInitStatus(workspaceId: string): Promise<InitStatus | null> {
    return this.store.readPersisted(workspaceId);
  }

  /**
   * Replay init events for a workspace.
   * Delegates to EventStore.replay() which:
   * 1. Checks in-memory state first, then falls back to disk
   * 2. Serializes state into events via serializeInitEvents()
   * 3. Emits events (init-start, init-output*, init-end)
   *
   * This is called during AgentSession.emitHistoricalEvents() to ensure
   * init state is visible after page reloads.
   */
  async replayInit(workspaceId: string): Promise<void> {
    if (!this.store.hasState(workspaceId)) {
      const persisted = await this.readUnownedRunningInit(workspaceId);
      if (persisted != null) {
        // Written by startInit and never finalized, with no live init anywhere: the process that
        // ran it is gone and the checkout may be empty or partial. Record the failure once so
        // this and every later replay show the creation as failed.
        const endTime = Date.now();
        await this.store.persist(
          workspaceId,
          {
            ...persisted,
            status: "error",
            exitCode: -1,
            endTime,
            lines: [
              ...(persisted.lines ?? []),
              { line: INTERRUPTED_INIT_LINE, isError: true, timestamp: endTime },
            ],
          },
          // #5391: a startInit that began during this replay owns the record now; its
          // "running" must not be overwritten by the crashed run's failure.
          { shouldWrite: () => !this.store.hasState(workspaceId) }
        );
      }
    }
    // Pass workspaceId as context for serialization
    await this.store.replay(workspaceId, { workspaceId });
  }

  /**
   * The persisted init record if it says "running" but no init runs it anymore. The caller has
   * no in-memory state for it; #4801: a live init lease (#4890) means another backend on this
   * Xum root (the desktop app beside a `xum server`) still runs it, so the record is not ours to
   * judge. Read again after the lease probe, so an owner that finished and released its lease
   * meanwhile is judged by its final status, not by the stale "running".
   */
  private async readUnownedRunningInit(workspaceId: string): Promise<InitStatus | null> {
    if ((await this.store.readPersisted(workspaceId))?.status !== "running") return null;
    // #4918: the record lock covers the whole time an owner can write the record; the init lease
    // is still probed for owners running an older build.
    if (await this.locks.useLeasesFor(this.config).isHeld(workspaceId, "init")) return null;
    if (await this.isRecordLockHeld(workspaceId)) return null;
    const persisted = await this.store.readPersisted(workspaceId);
    return persisted?.status === "running" ? persisted : null;
  }

  /** Take this backend's init-record lock for the workspace (#4918), or null if it fails. */
  private async acquireRecordLock(workspaceId: string): Promise<(() => Promise<void>) | null> {
    // The lock path is this backend's own: an earlier claim's release must finish first.
    await this.recordReleases.get(workspaceId);
    try {
      return await this.locks.acquireCrossProcessLock({
        lockPath: path.join(
          initRecordLockDir(this.config.rootDir, workspaceId),
          `${this.recordLockToken}.lock`
        ),
        acquireTimeoutMs: 0,
        staleMs: INIT_RECORD_LOCK_STALE_MS,
        timeoutMessage: `The init record lock of ${workspaceId} is unexpectedly held.`,
      });
    } catch (error) {
      log.warn(`Failed to take the init record lock for ${workspaceId}`, {
        error: getErrorMessage(error),
      });
      return null;
    }
  }

  /** Release the claim's record lock unless a newer startInit took it over (it releases then). */
  private async releaseRecordClaim(
    workspaceId: string,
    claim: InitRecordClaim | undefined
  ): Promise<void> {
    if (claim == null || this.recordClaims.get(workspaceId) !== claim) return;
    this.recordClaims.delete(workspaceId);
    const releasing = (async () => {
      // A status write already past its shouldWrite check still lands: drain the workspace's
      // queued writes (a no-op turn on their lock) before a replay may judge the record.
      await this.locks.workspaceFiles.withLock(workspaceId, () => Promise.resolve());
      const release = await claim.lock;
      await release?.().catch((error: unknown) => {
        // A failed release leaves the lock held (fail closed): replays leave the record alone.
        log.warn(`Failed to release the init record lock for ${workspaceId}`, {
          error: getErrorMessage(error),
        });
      });
    })();
    this.recordReleases.set(workspaceId, releasing);
    await releasing;
    if (this.recordReleases.get(workspaceId) === releasing) this.recordReleases.delete(workspaceId);
  }

  /** Whether any backend's live init-record lock exists for the workspace (#4918). */
  private async isRecordLockHeld(workspaceId: string): Promise<boolean> {
    const dir = initRecordLockDir(this.config.rootDir, workspaceId);
    let names: string[];
    try {
      names = await fsPromises.readdir(dir);
    } catch (error) {
      // Unreadable: its holders cannot be ruled out.
      return !hasErrorCode(error, "ENOENT");
    }
    for (const name of names) {
      // Only published lock files: the kit's temp and takeover-guard files end differently. This
      // backend's own is skipped: with no in-memory state here (replayInit), it is being released.
      if (!name.endsWith(".lock") || name === `${this.recordLockToken}.lock`) continue;
      if ((await this.locks.inspectCrossProcessLock(path.join(dir, name))).state === "held") {
        return true;
      }
    }
    return false;
  }

  /**
   * Delete persisted init status from disk.
   * Useful for testing or manual cleanup.
   * Does NOT clear in-memory state (for active replay).
   */
  async deleteInitStatus(workspaceId: string): Promise<void> {
    await this.store.deletePersisted(workspaceId);
  }

  /**
   * Clear in-memory state for a workspace.
   * Useful for testing or cleanup after workspace deletion.
   * Does NOT delete disk file (use deleteInitStatus for that).
   *
   * Also cancels any running init promises to prevent orphaned waiters.
   */
  clearInMemoryState(workspaceId: string): void {
    this.store.deleteState(workspaceId);
    // Cleared state writes nothing more, so the record lock (#4918) goes too. Not awaited: callers
    // clear synchronously, and a late release only makes replays leave the record alone longer.
    void this.releaseRecordClaim(workspaceId, this.recordClaims.get(workspaceId));

    // Cancel any running init promise for this workspace
    const promiseEntry = this.initPromises.get(workspaceId);
    if (promiseEntry) {
      promiseEntry.reject(new Error(`Workspace ${workspaceId} was deleted`));
      promiseEntry.resolveHookPhase();
      this.initPromises.delete(workspaceId);
    }
  }

  /** Record a task checkout whose launch sanitize failed, before its init completes (#4674). */
  markCheckoutUnsanitized(workspaceId: string): void {
    this.unsanitizedCheckouts.add(workspaceId);
  }

  getUnsanitizedCheckoutError(workspaceId: string): UnsanitizedTaskCheckoutError | undefined {
    return this.unsanitizedCheckouts.has(workspaceId) || this.hasPersistedMarker(workspaceId)
      ? new UnsanitizedTaskCheckoutError(workspaceId)
      : undefined;
  }

  /** The row's persisted marker (written with the launch failure) survives a restart. */
  private hasPersistedMarker(workspaceId: string): boolean {
    // Stat-keyed snapshot: cheap on the send and discovery paths.
    for (const project of this.config.loadConfigOrDefault().projects.values()) {
      const row = project.workspaces.find((workspace) => workspace.id === workspaceId);
      if (row) return row.taskCheckoutUnsanitized === true;
    }
    return false;
  }

  /**
   * Wait for workspace initialization to complete.
   * Used by tools (bash, file_*) to ensure files are ready before executing.
   *
   * Behavior:
   * - No init state: Returns immediately (init not needed or backwards compat)
   * - Init succeeded/failed: Returns immediately (tools proceed regardless of init outcome)
   * - Init running: waits for runtime provisioning to reach the hook phase (no timeout),
   *   then waits up to 5 minutes from hook start before proceeding anyway.
   * - If abortSignal is provided, resolves early when aborted.
   * - If the workspace is deleted during init, resolves early when state is cleared.
   *
   * This method NEVER throws - tools should always proceed. If init fails or times out,
   * the tool will either succeed (if init wasn't critical) or fail with its own error
   * (e.g., file not found). This provides better error messages than blocking on init.
   *
   * Promise-based approach eliminates race conditions:
   * - Multiple tools share the same promise (no duplicate listeners)
   * - No event cleanup needed (promise auto-resolves once)
   * - Timeout races handled by Promise.race()
   *
   * @param workspaceId Workspace ID to wait for
   * @param abortSignal Optional signal to abort the wait early
   */
  async waitForInit(workspaceId: string, abortSignal?: AbortSignal): Promise<void> {
    const state = this.getInitState(workspaceId);

    // No init state - proceed immediately (backwards compat or init not needed)
    if (!state) {
      return;
    }

    // Init already completed (success or failure) - proceed immediately
    // Tools should work regardless of init outcome
    if (state.status !== "running") {
      return;
    }

    // Early exit if already aborted
    if (abortSignal?.aborted) {
      return;
    }

    // Init is running - wait for completion promise with timeout
    const promiseEntry = this.initPromises.get(workspaceId);

    if (!promiseEntry) {
      // State says running but no promise exists (shouldn't happen, but handle gracefully)
      log.error(`Init state is running for ${workspaceId} but no promise found, proceeding`);
      return;
    }

    const INIT_HOOK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

    // Track cleanup handlers
    let timeoutId: NodeJS.Timeout | undefined;
    let abortHandler: (() => void) | undefined;

    try {
      const abortPromise = new Promise<void>((resolve) => {
        if (!abortSignal) return; // Never resolves if no signal
        if (abortSignal.aborted) {
          resolve();
          return;
        }
        abortHandler = () => resolve();
        abortSignal.addEventListener("abort", abortHandler, { once: true });
      });

      // Intentional: provisioning (Coder/devcontainer/etc.) can be long-running, so we
      // avoid timeouts until .xum/init begins. The wait is still interruptible via
      // abortSignal or workspace deletion (clearInMemoryState).
      const phase = state.phase ?? "runtime_setup";
      if (phase === "runtime_setup") {
        const first = await Promise.race([
          promiseEntry.promise.then(() => "complete"),
          promiseEntry.hookPhasePromise.then(() => "hook"),
          abortPromise.then(() => "abort"),
        ]);
        if (first !== "hook") {
          return;
        }
      }

      // The hook's timeout below may release tools before init ends, never before these steps.
      await promiseEntry.checkoutStepsSettled;

      const hookStart = state.hookStartTime ?? state.startTime;
      const elapsed = Date.now() - hookStart;
      const remaining = Math.max(0, INIT_HOOK_TIMEOUT_MS - elapsed);

      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          log.error(
            `Init timeout for ${workspaceId} after 5 minutes - tools will proceed anyway. ` +
              `Init will continue in background.`
          );
          resolve();
        }, remaining);
        // Don't keep Node alive just for this timeout (allows tests to exit)
        timeoutId.unref();
      });

      // Race between completion, timeout, and abort
      await Promise.race([promiseEntry.promise, timeoutPromise, abortPromise]);
    } catch (error) {
      // Init promise was rejected (e.g., workspace deleted)
      // Log and proceed anyway - let the tool fail with its own error if needed
      const errorMsg = getErrorMessage(error);
      log.error(`Init wait interrupted for ${workspaceId}: ${errorMsg} - proceeding anyway`);
    } finally {
      // Clean up timeout to prevent spurious error logs
      if (timeoutId) clearTimeout(timeoutId);
      // Clean up abort listener to prevent memory leak
      if (abortHandler && abortSignal) {
        abortSignal.removeEventListener("abort", abortHandler);
      }
    }
  }
}
