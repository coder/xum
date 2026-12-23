import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as path from "node:path";
import type { Config } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import {
  createWorkspaceServiceMocks,
  createTestConfig,
  saveLocalParentWorkspace,
  streamEnd,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

/**
 * R8 for task(kind: "workspace"): a call over maxParallelAgentTasks waits for a slot instead of
 * failing, creates nothing while it waits, and creates and starts its turn when a slot frees.
 */

/** create() that registers one new workspace per call: target-1, target-2, ... */
function createDistinctWorkspaces(config: Config, projectPath: string, idPrefix = "target") {
  let created = 0;
  return mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
    created += 1;
    const id = `${idPrefix}-${created}`;
    const metadata: WorkspaceMetadata = {
      id,
      name: id,
      title: args[3],
      projectName: "repo",
      projectPath,
      runtimeConfig: { type: "local" },
      createdAt: "2026-12-15T00:00:00.000Z",
    };
    await config.editConfig((cfg) => {
      cfg.projects.get(projectPath)?.workspaces.push({
        path: path.join(projectPath, id),
        id,
        name: id,
        title: args[3],
        createdAt: metadata.createdAt,
        runtimeConfig: { type: "local" },
        tags: args[7],
      });
      return cfg;
    });
    return Ok({ metadata });
  });
}

type TurnResult = Awaited<ReturnType<WorkspaceTurnManager["createWorkspaceTurnWhenSlotFree"]>>;

/** Which of the calls in flight returns first, and its result. */
function firstToReturn(
  calls: Record<string, { promise: Promise<TurnResult> }>
): Promise<{ title: string; turn: TurnResult }> {
  return Promise.race(
    Object.entries(calls).map(([title, call]) => call.promise.then((turn) => ({ title, turn })))
  );
}

/** A call in flight, and whether it has returned yet. */
function track(call: Promise<TurnResult>): { promise: Promise<TurnResult>; returned: boolean } {
  const tracked = { promise: call, returned: false };
  void call.then(() => {
    tracked.returned = true;
  });
  return tracked;
}

describe("workspace turns over maxParallelAgentTasks", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUp(maxParallelAgentTasks: number) {
    const config = await createTestConfig(rootDir);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    await config.editConfig((cfg) => {
      cfg.taskSettings = { maxParallelAgentTasks, maxTaskNestingDepth: 3 };
      return cfg;
    });
    return { ...startBackend(config, parentId, projectPath), projectPath };
  }

  /** One Xum backend's task stack over a config root, as a second process on that root has. */
  function startBackend(
    config: Config,
    parentId: string,
    projectPath: string,
    targetIdPrefix = "target"
  ) {
    // Every accepted send reaches acceptance, as WorkspaceService does once the stream starts.
    const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
      const internal = args[3] as { onAccepted?: () => Promise<void> | void } | undefined;
      await internal?.onAccepted?.();
      return Ok(undefined);
    });
    const create = createDistinctWorkspaces(config, projectPath, targetIdPrefix);
    const { workspaceService } = createWorkspaceServiceMocks({ create, sendMessage });
    const { taskService, aiService } = createTaskServiceHarness(config, { workspaceService });
    const manager = workspaceTurnManagerFor(taskService);
    const startTurn = (
      prompt: string,
      options: {
        workspace?: { mode: "new" } | { mode: "existing"; workspaceId: string };
        ownerWorkspaceId?: string;
        abortSignal?: AbortSignal;
      } = {}
    ) =>
      manager.createWorkspaceTurnWhenSlotFree({
        ownerWorkspaceId: options.ownerWorkspaceId ?? parentId,
        prompt,
        title: prompt,
        workspace: options.workspace ?? { mode: "new" },
        ...(options.abortSignal != null ? { abortSignal: options.abortSignal } : {}),
      });
    const sentPrompts = () => sendMessage.mock.calls.map((call) => call[1] as string);
    const createdTitles = () => create.mock.calls.map((call) => call[3]);
    /** Runs the queue drain and lets a woken call act on it, so a call still waiting has not returned. */
    const settle = async () => {
      await taskService.maybeStartQueuedTasks();
      await Bun.sleep(50);
    };
    return {
      config,
      parentId,
      taskService,
      aiService,
      manager,
      startTurn,
      sentPrompts,
      createdTitles,
      settle,
    };
  }

  /** Ends the turn's stream, then waits for the queue drain its settlement schedules. */
  async function endTurn(
    taskService: TaskService,
    ownerWorkspaceId: string,
    turn: TurnResult
  ): Promise<void> {
    if (!turn.success) throw new Error(turn.error);
    const record = await workspaceTurnSnapshot(taskService, ownerWorkspaceId, turn.data.taskId);
    if (record == null) throw new Error(`no handle ${turn.data.taskId}`);
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: turn.data.workspaceId,
      messageId: `${turn.data.taskId}-reply`,
      metadata: {
        model: "anthropic:claude-opus-5-5",
        agentId: "exec",
        finishReason: "stop",
        muxMetadata: workspaceTurnMuxMetadata(ownerWorkspaceId, turn.data.taskId, record.turnId),
      },
      parts: [{ type: "text", text: "Done." }],
    });
    await taskService.maybeStartQueuedTasks();
  }

  /** Another backend's sub-agent under the owner, holding a slot while it runs. */
  function setForeignTaskStatus(
    config: Config,
    parentId: string,
    taskStatus: "running" | "reported"
  ): Promise<void> {
    return config.editConfig((cfg) => {
      const project = [...cfg.projects.values()].find((candidate) =>
        candidate.workspaces.some((workspace) => workspace.id === parentId)
      );
      const row = project?.workspaces.find((workspace) => workspace.id === "foreign-task");
      if (row != null) row.taskStatus = taskStatus;
      else {
        project?.workspaces.push({
          path: path.join(rootDir, "foreign-task"),
          id: "foreign-task",
          name: "foreign-task",
          createdAt: "2026-12-15T00:00:00.000Z",
          runtimeConfig: { type: "local" },
          parentWorkspaceId: parentId,
          agentId: "explore",
          taskStatus,
        });
      }
      return cfg;
    });
  }

  test("CLI and delegated turns wait in the same line and release capacity in both directions", async () => {
    const { parentId, taskService, manager, startTurn, createdTitles } = await setUp(1);
    const acquire = (id: string) => manager.acquireCliSlot(id, new AbortController().signal);
    const release = await acquire("starter");
    assert(release);
    const flat = startTurn("First");
    const cli = acquire("second");
    await taskService.maybeStartQueuedTasks();
    expect(createdTitles()).toEqual([]);
    release();
    const first = await flat;
    expect(manager.isCliQueued("second")).toBe(true);
    await endTurn(taskService, parentId, first);
    const done = await cli;
    assert(done);
    const later = startTurn("Later");
    await taskService.maybeStartQueuedTasks();
    expect(createdTitles()).toEqual(["First"]);
    done();
    await endTurn(taskService, parentId, await later);
    expect(await manager.countActiveWorkspaceTurns()).toBe(0);
  });

  test("a CLI continuation reuses a flat task slot and a blocked caller can lend it only once", async () => {
    const { config, parentId, taskService, manager } = await setUp(1);
    await setForeignTaskStatus(config, parentId, "running");
    const acquire = (id: string) => manager.acquireCliSlot(id, new AbortController().signal);
    const earlier = acquire("earlier");
    const owner = await acquire("foreign-task");
    assert(owner);
    expect(
      taskService.countActiveAgentTasks(config.loadConfigOrDefault()) +
        (await manager.countActiveWorkspaceTurns())
    ).toBe(1);
    expect(manager.isCliQueued("earlier")).toBe(true);
    const later = acquire("later");
    const firstWait = taskService.startForegroundAwait("foreign-task");
    const lastWait = taskService.startForegroundAwait("foreign-task");
    await taskService.maybeStartQueuedTasks();
    const first = await earlier;
    assert(first);
    expect(manager.isCliQueued("later")).toBe(true);
    firstWait();
    first();
    const second = await later;
    assert(second);
    lastWait();
    const detached = acquire("detached");
    second();
    await taskService.maybeStartQueuedTasks();
    expect(manager.isCliQueued("detached")).toBe(true);
    await setForeignTaskStatus(config, parentId, "reported");
    owner();
    const release = await detached;
    assert(release);
    release();
    await taskService.maybeStartQueuedTasks();
  });

  test("canceling a CLI waiter and releasing an older ticket cannot free its replacement", async () => {
    const { manager, taskService } = await setUp(1);
    const controller = new AbortController();
    const acquire = (id: string) => manager.acquireCliSlot(id, new AbortController().signal);
    const first = await acquire("same");
    assert(first);
    const canceled = manager.acquireCliSlot("same", controller.signal);
    controller.abort();
    expect(await canceled).toBeUndefined();
    const replacement = acquire("same");
    first();
    const release = await replacement;
    assert(release);
    const last = acquire("other");
    first();
    await taskService.maybeStartQueuedTasks();
    expect(manager.isCliQueued("other")).toBe(true);
    release();
    const done = await last;
    assert(done);
    done();
    await taskService.maybeStartQueuedTasks();
  });

  test("a call over the limit creates nothing while it waits, then starts its turn", async () => {
    const { parentId, taskService, manager, startTurn, sentPrompts, createdTitles, settle } =
      await setUp(1);
    const first = await startTurn("First");
    expect(first).toMatchObject({ success: true, data: { status: "running" } });

    const second = track(startTurn("Second"));
    await settle();

    expect(second.returned).toBe(false);
    expect(createdTitles()).toEqual(["First"]);
    expect(sentPrompts()).toEqual(["First"]);
    expect(await manager.listActiveWorkspaceTurnTaskIdsForOwner(parentId)).toHaveLength(1);

    await endTurn(taskService, parentId, first);

    expect(await second.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(createdTitles()).toEqual(["First", "Second"]);
    expect(sentPrompts()).toEqual(["First", "Second"]);
  });

  test("waiting calls start in the order they began waiting, one per freed slot", async () => {
    const { parentId, taskService, startTurn, sentPrompts, settle } = await setUp(1);
    const first = await startTurn("First");
    const second = track(startTurn("Second"));
    await settle();
    const third = track(startTurn("Third"));
    await settle();

    await endTurn(taskService, parentId, first);
    const secondResult = await second.promise;
    await settle();
    expect(sentPrompts()).toEqual(["First", "Second"]);
    expect(third.returned).toBe(false);

    await endTurn(taskService, parentId, secondResult);
    expect(await third.promise).toMatchObject({ success: true });
    expect(sentPrompts()).toEqual(["First", "Second", "Third"]);
  });

  test("an interrupted waiting call creates nothing, and the slot goes to the next call", async () => {
    const { parentId, taskService, startTurn, sentPrompts, createdTitles, settle } = await setUp(1);
    const first = await startTurn("First");
    const interrupt = new AbortController();
    const second = track(startTurn("Second", { abortSignal: interrupt.signal }));
    await settle();
    const third = track(startTurn("Third"));
    await settle();

    interrupt.abort();
    const secondResult = await second.promise;
    expect(secondResult.success).toBe(false);
    expect(secondResult.success ? "" : secondResult.error).toContain("no workspace was created");

    await endTurn(taskService, parentId, first);
    expect(await third.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(createdTitles()).toEqual(["First", "Third"]);
    expect(sentPrompts()).toEqual(["First", "Third"]);
  });

  test("a call interrupted after it was woken does not start once it is admitted", async () => {
    const { config, taskService, manager, startTurn, sentPrompts, createdTitles, settle } =
      await setUp(1);
    await startTurn("First");
    const interrupt = new AbortController();
    const second = track(startTurn("Second", { abortSignal: interrupt.signal }));
    await settle();

    // Woken while another creation holds the task-creation lock, then interrupted before its
    // retry gets that lock and claims the slot.
    {
      await using _creation = await taskService.acquireTaskCreationLock();
      await config.editConfig((cfg) => {
        cfg.taskSettings = { maxParallelAgentTasks: 2, maxTaskNestingDepth: 3 };
        return cfg;
      });
      await manager.wakeParallelSlotWaiters();
      interrupt.abort();
    }

    const secondResult = await second.promise;
    expect(secondResult.success ? "" : secondResult.error).toContain("no workspace was created");
    expect(createdTitles()).toEqual(["First"]);
    expect(sentPrompts()).toEqual(["First"]);
  });

  test("a call that is already interrupted when it would wait returns at once", async () => {
    const { startTurn, createdTitles } = await setUp(1);
    await startTurn("First");

    const never = await startTurn("Never", { abortSignal: AbortSignal.abort() });

    expect(never.success ? "" : never.error).toContain("no workspace was created");
    expect(createdTitles()).toEqual(["First"]);
  });

  test("a woken call that fails otherwise hands the slot to the next waiting call", async () => {
    const { config, parentId, taskService, startTurn, sentPrompts, settle } = await setUp(1);
    const first = await startTurn("First");
    if (!first.success) throw new Error(first.error);
    await endTurn(taskService, parentId, first);
    await startTurn("Second");
    const followUp = track(
      startTurn("Follow-up", {
        workspace: { mode: "existing", workspaceId: first.data.workspaceId },
      })
    );
    await settle();
    const third = track(startTurn("Third"));
    await settle();
    // The follow-up's target is archived while it waits, so its retry fails once it is woken.
    // One more slot, then exactly one drain: it wakes only the follow-up.
    await config.editConfig((cfg) => {
      for (const project of cfg.projects.values()) {
        for (const workspace of project.workspaces) {
          if (workspace.id === first.data.workspaceId)
            workspace.archivedAt = "2026-12-15T01:00:00Z";
        }
      }
      cfg.taskSettings = { maxParallelAgentTasks: 2, maxTaskNestingDepth: 3 };
      return cfg;
    });
    await taskService.maybeStartQueuedTasks();

    expect(await followUp.promise).toMatchObject({ success: false });
    expect(await third.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["First", "Second", "Third"]);
  });

  test("a slot a sub-agent holds is not free for a waiting call, which keeps its place", async () => {
    const { config, parentId, startTurn, sentPrompts, settle, taskService } = await setUp(1);
    const setSubAgentStatus = (taskStatus: "running" | "reported") =>
      config.editConfig((cfg) => {
        for (const project of cfg.projects.values()) {
          const row = project.workspaces.find((workspace) => workspace.id === "sub-agent");
          if (row != null) row.taskStatus = taskStatus;
          else if (project.workspaces.some((workspace) => workspace.id === parentId)) {
            project.workspaces.push({
              path: path.join(rootDir, "sub-agent"),
              id: "sub-agent",
              name: "sub-agent",
              createdAt: "2026-12-15T00:00:00.000Z",
              runtimeConfig: { type: "local" },
              parentWorkspaceId: parentId,
              agentId: "explore",
              taskStatus,
            });
          }
        }
        return cfg;
      });
    await setSubAgentStatus("running");
    const first = track(startTurn("First"));
    await settle();
    const second = track(startTurn("Second"));
    await settle();
    expect([first.returned, second.returned]).toEqual([false, false]);

    await setSubAgentStatus("reported");
    await taskService.maybeStartQueuedTasks();

    expect(await first.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["First"]);
  });

  test("a waiting call starts when a slot frees that sends this backend no signal", async () => {
    const { config, parentId, manager, startTurn, sentPrompts, settle } = await setUp(1);
    manager.parallelSlotRecheckMs = 50;
    // Another backend's sub-agent holds the only slot, and finishes there.
    await setForeignTaskStatus(config, parentId, "running");
    const first = track(startTurn("First"));
    await settle();
    expect(first.returned).toBe(false);

    await setForeignTaskStatus(config, parentId, "reported");

    expect(await first.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["First"]);
  });

  test("a new call waits behind a waiting call even when it finds the slot free", async () => {
    const { config, parentId, taskService, startTurn, sentPrompts, settle } = await setUp(1);
    await setForeignTaskStatus(config, parentId, "running");
    const waiter = track(startTurn("Waiter"));
    await settle();
    // Another backend's sub-agent frees the slot, which signals this backend nothing, and a new
    // call arrives before the waiting call's recheck.
    await setForeignTaskStatus(config, parentId, "reported");
    const late = track(startTurn("Late"));
    const started = await firstToReturn({ Waiter: waiter, Late: late });

    expect(started.title).toBe("Waiter");
    expect(late.returned).toBe(false);
    await endTurn(taskService, parentId, started.turn);
    expect(await late.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["Waiter", "Late"]);
  });

  test("a woken call that another creation beats to the slot keeps its place in line", async () => {
    const { parentId, taskService, manager, startTurn, sentPrompts, settle } = await setUp(1);
    const first = await startTurn("First");
    const second = track(startTurn("Second"));
    await settle();
    const third = track(startTurn("Third"));
    await settle();
    // A creation that does not wait in line (a follow-up to an idle sub-agent, say) takes the
    // slot First frees, after Second is woken and before Second claims it.
    const intruded = Promise.withResolvers<TurnResult>();
    let intrusion: "idle" | "armed" | "done" = "idle";
    const wake = manager.wakeParallelSlotWaiters.bind(manager);
    spyOn(manager, "wakeParallelSlotWaiters").mockImplementation(async () => {
      if (intrusion === "idle") intrusion = "armed";
      await wake();
    });
    const acquire = taskService.acquireTaskCreationLock.bind(taskService);
    spyOn(taskService, "acquireTaskCreationLock").mockImplementation(async () => {
      if (intrusion === "armed") {
        intrusion = "done";
        intruded.resolve(
          await manager.createWorkspaceTurn({
            ownerWorkspaceId: parentId,
            prompt: "Intruder",
            title: "Intruder",
            workspace: { mode: "new" },
          })
        );
      }
      return acquire();
    });

    await endTurn(taskService, parentId, first);
    const intruder = await intruded.promise;
    expect(sentPrompts()).toEqual(["First", "Intruder"]);
    expect([second.returned, third.returned]).toEqual([false, false]);

    await endTurn(taskService, parentId, intruder);
    const next = await firstToReturn({ Second: second, Third: third });

    expect(next.title).toBe("Second");
    await endTurn(taskService, parentId, next.turn);
    expect(await third.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["First", "Intruder", "Second", "Third"]);
  });

  test("two backends on one config root wait for each other's slots without counting each other's waiting calls", async () => {
    const a = await setUp(1);
    // A second Xum process on the same root, with its own owner workspace.
    const ownerB = "2222222222";
    await a.config.editConfig((cfg) => {
      cfg.projects.get(a.projectPath)?.workspaces.push({
        path: path.join(rootDir, "owner-b"),
        id: ownerB,
        name: "owner-b",
        createdAt: "2026-12-15T00:00:00.000Z",
        runtimeConfig: { type: "local" },
      });
      return cfg;
    });
    const b = startBackend(await createTestConfig(rootDir), ownerB, a.projectPath, "b-target");
    const running = async () => [
      await a.manager.countActiveWorkspaceTurns(),
      await b.manager.countActiveWorkspaceTurns(),
    ];

    const first = await a.startTurn("A first");
    const fromB = track(b.startTurn("B waits", { ownerWorkspaceId: ownerB }));
    await b.settle();
    const fromA = track(a.startTurn("A waits"));
    await a.settle();

    // Each backend counts the one running turn, and neither the other's waiting call nor its own.
    expect(await running()).toEqual([1, 1]);
    expect([fromA.returned, fromB.returned]).toEqual([false, false]);

    // A's freed slot goes to A's waiting call (its drain), and B's next check finds it taken.
    await endTurn(a.taskService, a.parentId, first);
    const startedInA = await fromA.promise;
    expect(startedInA).toMatchObject({ success: true, data: { status: "running" } });
    await b.settle();
    expect(fromB.returned).toBe(false);
    expect(await running()).toEqual([1, 1]);

    // B's check, which no signal from A triggers, takes the next freed slot.
    await endTurn(a.taskService, a.parentId, startedInA);
    await b.settle();
    expect(await fromB.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(a.sentPrompts()).toEqual(["A first", "A waits"]);
    expect(b.sentPrompts()).toEqual(["B waits"]);
    expect(await running()).toEqual([1, 1]);
  });

  test("a follow-up to an idle workspace over the limit waits, then starts there", async () => {
    const { parentId, taskService, startTurn, sentPrompts, settle } = await setUp(1);
    const first = await startTurn("First");
    if (!first.success) throw new Error(first.error);
    await endTurn(taskService, parentId, first);
    const second = await startTurn("Second");

    const followUp = track(
      startTurn("Follow-up", {
        workspace: { mode: "existing", workspaceId: first.data.workspaceId },
      })
    );
    await settle();
    expect(followUp.returned).toBe(false);
    expect(sentPrompts()).toEqual(["First", "Second"]);

    await endTurn(taskService, parentId, second);

    expect(await followUp.promise).toMatchObject({
      success: true,
      data: { status: "running", workspaceId: first.data.workspaceId },
    });
    expect(sentPrompts()).toEqual(["First", "Second", "Follow-up"]);
  });

  test("an owner whose own turn holds a slot is refused over the limit instead of waiting", async () => {
    const { startTurn, sentPrompts, createdTitles } = await setUp(1);
    // The outer turn holds the only slot; its own workspace then asks for one more turn. Waiting
    // would hold that slot forever, and lending it would put two turns over a limit of one.
    const outer = await startTurn("Outer");
    if (!outer.success) throw new Error(outer.error);

    const inner = await startTurn("Inner", { ownerWorkspaceId: outer.data.workspaceId });

    expect(inner.success ? "" : inner.error).toContain("maxParallelAgentTasks exceeded");
    expect(createdTitles()).toEqual(["Outer"]);
    expect(sentPrompts()).toEqual(["Outer"]);
  });

  test("an owner whose own turn holds a slot takes a free slot that a waiting call is in line for", async () => {
    const { config, parentId, startTurn, sentPrompts, settle } = await setUp(2);
    const outer = await startTurn("Outer");
    if (!outer.success) throw new Error(outer.error);
    await setForeignTaskStatus(config, parentId, "running");
    const stopWaiting = new AbortController();
    const waiter = track(startTurn("Waiter", { abortSignal: stopWaiting.signal }));
    await settle();
    // The foreign sub-agent frees a slot, which signals nothing, so the waiting call still waits.
    // Refusing the owner, which cannot wait, would fail a call while a slot is free.
    await setForeignTaskStatus(config, parentId, "reported");

    const inner = await startTurn("Inner", { ownerWorkspaceId: outer.data.workspaceId });

    expect(inner).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["Outer", "Inner"]);
    expect(waiter.returned).toBe(false);
    stopWaiting.abort();
    expect(await waiter.promise).toMatchObject({ success: false });
  });

  test("a sub-agent that holds a slot is refused over the limit instead of waiting", async () => {
    const { config, parentId, startTurn, createdTitles } = await setUp(1);
    await config.editConfig((cfg) => {
      const project = [...cfg.projects.values()].find((candidate) =>
        candidate.workspaces.some((workspace) => workspace.id === parentId)
      );
      project?.workspaces.push({
        path: path.join(rootDir, "sub-agent"),
        id: "sub-agent",
        name: "sub-agent",
        createdAt: "2026-12-15T00:00:00.000Z",
        runtimeConfig: { type: "local" },
        parentWorkspaceId: parentId,
        agentId: "exec",
        taskStatus: "running",
      });
      return cfg;
    });

    const nested = await startTurn("Nested", { ownerWorkspaceId: "sub-agent" });

    expect(nested.success ? "" : nested.error).toContain("maxParallelAgentTasks exceeded");
    expect(createdTitles()).toEqual([]);
  });

  test("deciding to refuse a slot-holding owner never makes its slot look free", async () => {
    const { taskService, aiService, startTurn } = await setUp(2);
    const outer = await startTurn("Outer");
    if (!outer.success) throw new Error(outer.error);
    // A second turn fills the limit; counting it asks whether its workspace streams.
    await startTurn("Other");
    // Every count asks whether workspaces stream (none does here, as sends are stubbed): record
    // whether the owner looked free at each of those moments.
    const ownerLookedFree: boolean[] = [];
    spyOn(aiService, "isStreaming").mockImplementation(() => {
      ownerLookedFree.push(taskService.isForegroundAwaiting(outer.data.workspaceId));
      return false;
    });

    const inner = await startTurn("Inner", { ownerWorkspaceId: outer.data.workspaceId });

    expect(inner.success).toBe(false);
    expect(ownerLookedFree.length).toBeGreaterThan(0);
    expect(ownerLookedFree).not.toContain(true);
  });

  test("an owner that waits in the foreground frees its slot for a waiting call", async () => {
    const { manager, startTurn, sentPrompts, settle } = await setUp(2);
    const outer = await startTurn("Outer");
    if (!outer.success) throw new Error(outer.error);
    const inner = await startTurn("Inner", { ownerWorkspaceId: outer.data.workspaceId });
    if (!inner.success) throw new Error(inner.error);
    const second = track(startTurn("Second"));
    await settle();
    expect(second.returned).toBe(false);

    // No drain is called here: the wait itself must hand its slot to the waiting call.
    const stopWaiting = new AbortController();
    const waiting = manager
      .waitForWorkspaceTurn(inner.data.taskId, {
        requestingWorkspaceId: outer.data.workspaceId,
        abortSignal: stopWaiting.signal,
      })
      .catch(() => undefined);

    expect(await second.promise).toMatchObject({ success: true, data: { status: "running" } });
    expect(sentPrompts()).toEqual(["Outer", "Inner", "Second"]);
    stopWaiting.abort();
    await waiting;
  });
});
