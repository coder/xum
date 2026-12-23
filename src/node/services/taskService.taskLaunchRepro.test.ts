/**
 * Deterministic repros of races in the first launch of a sub-agent task,
 * startReservedAgentTask (taskService.ts). All of them are fixed: each test states the
 * correct contract and failed at its target assertion before its fix. Each control runs the same
 * steps on the path the code already handled.
 *
 * The launch runs for real, and so does its checkout: the parent's worktree runtime forks a git
 * worktree of a real repository under the test root. Only the init hook (runBackgroundInit) and the
 * WorkspaceHost (createWorkspaceServiceMocks) are stand-ins. The removal is its first step, the task workspace's mutation gate (what
 * WorkspaceService.remove takes before it marks the row); the second backend is a second
 * TaskService on its own Config over the same root.
 *
 * Run: bun test ./src/node/services/taskService.taskLaunchRepro.test.ts
 */
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import * as fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { Err, Ok, type Result } from "@/common/types/result";
import type { SendMessageError } from "@/common/types/errors";
import { WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE } from "@/constants/agentMessaging";
import { createMuxMessage } from "@/common/types/message";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import type { Config } from "@/node/config";
import type { InitStateManager } from "@/node/services/initStateManager";
import { UnsanitizedTaskCheckoutError } from "@/node/services/unsanitizedTaskCheckout";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { AgentSession } from "@/node/services/agentSession";
import { createAgentSessionHarness } from "@/node/services/agentSession.testHarness";
import type { TurnCompletion } from "@/node/services/streamManager";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import * as forkOrchestrator from "@/node/services/utils/forkOrchestrator";
import * as attemptSettlements from "@/node/services/subagentAttemptSettlements";
import { WorkspaceBusyError, workspaceUseLeasesFor } from "@/node/services/workspaceUseLeases";
import { createUnknownSendMessageError } from "@/node/services/utils/sendMessageError";
import type { TaskService } from "@/node/services/taskService";
import type { SendMessageInternalOptions } from "@/node/services/taskWorkspaceSeam";
import {
  createTestConfig,
  createTestProject,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  stubStableIds,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

const ROOT = "launch-root";
const CHILD = "launchchild1";
const BRIEF = "Survey the repository and report back";

interface Internals {
  startReservedAgentTask: (plan: { taskId: string }) => Promise<void>;
  markTaskLaunchFailed: (...args: unknown[]) => Promise<void>;
  materializeReservedTaskWorkspace: (...args: unknown[]) => Promise<unknown>;
}

describe("task launch races", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
    // The init hook is not under test; its registration with the host is.
    spyOn(runtimeFactory, "runBackgroundInit").mockResolvedValue(undefined);
  });
  afterEach(async () => {
    mock.restore();
    await removeTaskServiceTestRoot(rootDir);
  });

  /**
   * ROOT spawns CHILD. `materialize` runs once the launch's real fork returned (inside
   * materializeReservedTaskWorkspace), `beforeLaunch` before startReservedAgentTask, and `sanitize` where
   * sanitizeMaterializedTaskWorkspace runs (the sanitize/secrets window before the init starts).
   * `launched` resolves when startReservedAgentTask returns.
   */
  async function setUp(
    hooks: {
      materialize?: (config: Config) => Promise<void>;
      beforeLaunch?: (config: Config) => Promise<void>;
      sanitize?: (config: Config) => Promise<void> | void;
      /** The WorkspaceHost send, in place of an accepting mock. */
      send?: (
        workspaceId: string,
        message: string,
        options: unknown,
        internal?: SendMessageInternalOptions
      ) => Promise<Result<void, SendMessageError>>;
    } = {}
  ) {
    const config = await createTestConfig(rootDir);
    // A real repository: message delivery probes the child's checkout (the fork returns this path).
    const projectPath = await createTestProject(rootDir, "repo");
    await saveWorkspaces(
      config,
      projectPath,
      // The task inherits this runtime: its checkout is a git worktree under the test root (the
      // default srcBaseDir is the real ~/.xum/src).
      [
        {
          ...projectWorkspace(projectPath, "root", ROOT, {
            runtimeConfig: { type: "worktree", srcBaseDir: config.srcDir },
          }),
          // The parent's checkout is the initialized repository, so the fork runs git there.
          path: projectPath,
        },
      ],
      testTaskSettings(4, 3)
    );
    stubStableIds(config, [CHILD]);
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks(
      hooks.send != null ? { sendMessage: mock(hooks.send) } : {}
    );
    const { taskService, historyService } = createTaskServiceHarness(config, { workspaceService });
    const internals = taskService as unknown as Internals;

    // The launch forks a real checkout (the parent's worktree runtime adds a git worktree of the
    // project under config.srcDir). Pass-through: `forks` counts this backend's forks, `materialize`
    // runs once the fork returned, and `deleted` records each deletion of the forked checkout.
    const deleted: string[] = [];
    const checkouts: string[] = [];
    let forks = 0;
    const realFork = forkOrchestrator.orchestrateFork;
    spyOn(forkOrchestrator, "orchestrateFork").mockImplementation(async (params) => {
      if (params.config !== config) return realFork(params);
      forks++;
      const forked = await realFork(params);
      if (forked.success) {
        assert(
          forked.data.workspacePath.startsWith(config.srcDir),
          "the forked checkout stays under the test root"
        );
        // A real fork of the parent's checkout, not the create-from-trunk fallback.
        assert(forked.data.forkedFromSource, "the launch forks the parent's checkout");
        checkouts.push(forked.data.workspacePath);
        const runtime = forked.data.targetRuntime;
        const realDelete = runtime.deleteWorkspace.bind(runtime);
        spyOn(runtime, "deleteWorkspace").mockImplementation((...args) => {
          deleted.push(args[1]);
          return realDelete(...args);
        });
      }
      await hooks.materialize?.(config);
      return forked;
    });
    spyOn(workspaceService, "sanitizeMaterializedTaskWorkspace").mockImplementation(async () => {
      await hooks.sanitize?.(config);
      return undefined;
    });
    // Every init the launch starts, with the controller that aborts it.
    const inits: AbortController[] = [];
    spyOn(workspaceService, "registerExternalBackgroundInit").mockImplementation(
      (_id: string, controller: AbortController) => {
        inits.push(controller);
      }
    );

    let launchSettled!: () => void;
    const launched = new Promise<void>((resolve) => (launchSettled = resolve));
    const realLaunch = internals.startReservedAgentTask.bind(taskService);
    spyOn(internals, "startReservedAgentTask").mockImplementation(async (plan) => {
      try {
        await hooks.beforeLaunch?.(config);
        await realLaunch(plan);
      } finally {
        launchSettled();
      }
    });

    // markTaskLaunchFailed returns after the interrupted write and its stop-epoch bump: a message
    // sent before then is refused as overtaken by that stop.
    let failureSettled!: () => void;
    const launchFailureRecorded = new Promise<void>((resolve) => (failureSettled = resolve));
    const realMarkFailed = internals.markTaskLaunchFailed.bind(taskService);
    spyOn(internals, "markTaskLaunchFailed").mockImplementation(async (...args) => {
      try {
        await realMarkFailed(...args);
      } finally {
        failureSettled();
      }
    });

    return {
      config,
      taskService,
      historyService,
      launchFailureRecorded,
      workspaceService,
      sendMessage,
      deleted,
      inits,
      launched,
      forks: () => forks,
      /** Whether the checkout the launch forked is on disk. */
      checkoutExists: async () => {
        assert(checkouts.length === 1, "the launch forked exactly one checkout");
        return fs.access(checkouts[0]).then(
          () => true,
          () => false
        );
      },
      /** Copies of the initial brief in the child's history. */
      briefsInHistory: async () => {
        const history = await historyService.getHistoryFromLatestBoundary(CHILD);
        const messages = history.success ? history.data : [];
        return messages.filter(
          (message) =>
            message.role === "user" &&
            message.parts.some((part) => part.type === "text" && part.text.includes(BRIEF))
        ).length;
      },
      /** Inits still running: started and never aborted. */
      liveInits: () => inits.filter((controller) => !controller.signal.aborted).length,
    };
  }

  const spawn = (taskService: TaskService, abortSignal?: AbortSignal) =>
    taskService.createMany(
      [{ parentWorkspaceId: ROOT, kind: "agent", agentId: "explore", prompt: BRIEF, title: "T" }],
      abortSignal != null ? { abortSignal } : {}
    );

  // The parent's cancel, a Stop or a removal mark lands while the launch awaits the
  // sanitize/secrets step. Nothing aborts an init started after that, so the launch rechecks all
  // of them before it starts the init. The Stop and removal cases fail a recheck of the abort
  // signal alone.
  describe("a launch cancelled before its init starts leaves no init running", () => {
    test("cancel during the sanitize/secrets window", async () => {
      const controller = new AbortController();
      const s = await setUp({ sanitize: () => controller.abort() });

      await spawn(s.taskService, controller.signal);
      await s.launched;

      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
      // Target assertion.
      expect(s.liveInits()).toBe(0);
    });

    test("Stop during the sanitize/secrets window", async () => {
      // What a Stop persists first: the row turns interrupted.
      const s = await setUp({
        sanitize: (config) => editChild(config, { taskStatus: "interrupted" }),
      });

      await spawn(s.taskService);
      await s.launched;

      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
      expect(s.liveInits()).toBe(0);
    });

    test("removal mark during the sanitize/secrets window", async () => {
      // What a removal writes first: the pendingRemoval marker (it aborts only running inits).
      const s = await setUp({
        sanitize: (config) => editChild(config, { pendingRemoval: removalMarker() }),
      });

      await spawn(s.taskService);
      await s.launched;

      // The launch fails as the admission would have refused it (as the drain records it).
      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "interrupted",
        "the failed launch to be recorded"
      );
      expect(findWorkspaceInConfig(s.config, CHILD)?.pendingRemoval).toBeDefined();
      expect(s.inits.length).toBe(0);
    });

    test("an unreadable registry at the recheck fails the launch instead of leaving it starting", async () => {
      let failNextStrictRead = false;
      const s = await setUp({
        sanitize: () => {
          failNextStrictRead = true;
        },
      });
      const realLoad = s.config.loadConfigOrDefault.bind(s.config);
      spyOn(s.config, "loadConfigOrDefault").mockImplementation((options) => {
        if (!failNextStrictRead) return realLoad(options);
        failNextStrictRead = false;
        // What an unreadable config.json does: a strict read throws, a lenient one reads empty.
        if (options?.throwOnError === true) throw new Error("config.json is unreadable");
        return { ...realLoad(options), projects: new Map() };
      });

      await spawn(s.taskService);
      await s.launched;

      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "interrupted",
        "the failed launch to be recorded"
      );
      expect(s.inits.length).toBe(0);
    });

    test("control: a cancel during the fork stops the launch before the init", async () => {
      const controller = new AbortController();
      const s = await setUp({
        materialize: () => {
          controller.abort();
          return Promise.resolve();
        },
      });

      await spawn(s.taskService, controller.signal);
      await s.launched;

      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
      expect(s.liveInits()).toBe(0);
    });
  });

  // #5527: config.json turns unreadable while the launch runs. A lenient read returns an empty
  // registry, which the launch took for a removed row: it returned without settling, and the row
  // kept `starting` (and its task slot) until a restart. Each read that decides whether the
  // launch goes on is strict, so the throw reaches scheduleReservedTaskLaunch, which marks the
  // launch failed. The unreadable spell ends at the first strict read, which throws, as in the
  // pre-init recheck test above.
  describe("an unreadable registry during the launch fails it instead of leaving it starting (#5527)", () => {
    type Setup = Awaited<ReturnType<typeof setUp>>;
    const sites: Array<{
      name: string;
      /** Arms the unreadable spell right before the read under test (or a setUp hook does). */
      arm?: (s: Setup, unreadable: () => void) => void;
      armInHook?: "beforeLaunch" | "materialize";
      /** The checkout exists and its sanitize step has not run. */
      forked?: true;
    }> = [
      { name: "the start check", armInHook: "beforeLaunch" },
      {
        name: "the reuse probe before the fork",
        arm: (s, unreadable) => armAfter(s.taskService, "admitTaskDesktopRecovery", unreadable),
      },
      {
        name: "the gate right before the fork",
        arm: (s, unreadable) =>
          armAfter(s.taskService, "getExistingMaterializedTaskLaunch", unreadable),
      },
      { name: "the check after the fork", armInHook: "materialize", forked: true },
      {
        name: "the check before the sanitize step",
        forked: true,
        arm: (s, unreadable) => {
          // The first publication after the launch recorded the fork's checkout on the row. Only
          // that one: the failure recording publishes the row again, and a second spell there
          // made every later lenient read empty, hiding the recorded failure (#6092).
          const realEmit = s.taskService.emitWorkspaceMetadata.bind(s.taskService);
          let armed = false;
          spyOn(s.taskService, "emitWorkspaceMetadata").mockImplementation(async (id) => {
            const forkRecorded =
              findWorkspaceInConfig(s.config, CHILD)?.taskBaseCommitShaByProjectPath != null;
            await realEmit(id);
            if (id === CHILD && forkRecorded && !armed) {
              armed = true;
              unreadable();
            }
          });
        },
      },
    ];

    for (const site of sites) {
      test(site.name, async () => {
        let corrupt = false;
        const unreadable = () => {
          corrupt = true;
        };
        const s = await setUp({
          ...(site.armInHook != null
            ? { [site.armInHook]: () => Promise.resolve(unreadable()) }
            : {}),
        });
        site.arm?.(s, unreadable);
        // The init state the launch records for an unsanitized checkout (#4674).
        const initState = (s.taskService as unknown as { initStateManager: InitStateManager })
          .initStateManager;
        const unsanitized = new Set<string>();
        spyOn(initState, "markCheckoutUnsanitized").mockImplementation((id) => {
          unsanitized.add(id);
        });
        spyOn(initState, "getUnsanitizedCheckoutError").mockImplementation((id) =>
          unsanitized.has(id) ? new UnsanitizedTaskCheckoutError(id) : undefined
        );
        const realLoad = s.config.loadConfigOrDefault.bind(s.config);
        spyOn(s.config, "loadConfigOrDefault").mockImplementation((options) => {
          if (!corrupt) return realLoad(options);
          // What an unreadable config.json does: a strict read throws, a lenient one reads empty.
          if (options?.throwOnError === true) {
            corrupt = false;
            throw new Error("config.json is unreadable");
          }
          return { ...realLoad(options), projects: new Map() };
        });

        await spawn(s.taskService);
        await s.launched;
        // markTaskLaunchFailed has returned: its write and publication are done (#6092).
        await s.launchFailureRecorded;

        // Target assertion: the failed launch is recorded, so the row leaves `starting`.
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskLaunchError).toBe(
          "config.json is unreadable"
        );
        expect(s.inits.length).toBe(0);
        expect(s.sendMessage).not.toHaveBeenCalled();
        // A forked checkout whose sanitize step never ran is quarantined, not left resumable: a
        // resume would send into it without that launch-only step.
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskCheckoutUnsanitized).toBe(
          site.forked === true ? true : undefined
        );
      });
    }
  });

  // A removal unpublishes the row while the launch forks, or marks it (pendingRemoval) and deletes
  // the checkout before the fork recreates it. Before the fix, cleanupMaterializedTaskWorkspace
  // counted a missing row as "re-admitted by another writer" (undefined !== owned), so the checkout
  // the fork made was never deleted. The marked row is not deleted by the launch (the removal can
  // abort and release its marker mid-delete): the removal and the launch exclude each other instead
  // (#5531). The launch holds a lease the removal's mutation gate refuses, and the fork gate
  // refuses a leftover marker.
  describe("a checkout forked after its row was removed is deleted", () => {
    test("removal while the launch forks", async () => {
      const s = await setUp({
        // What WorkspaceService.remove's last config write does: the row is gone.
        materialize: (config) =>
          config.editConfig((cfg) => {
            for (const project of cfg.projects.values()) {
              project.workspaces = project.workspaces.filter((ws) => ws.id !== CHILD);
            }
            return cfg;
          }),
      });

      await spawn(s.taskService);
      await s.launched;

      expect(findWorkspaceInConfig(s.config, CHILD)).toBeUndefined();
      expect(s.deleted.length).toBe(1);
      expect(await s.checkoutExists()).toBe(false);
    });

    test("a removal that would mark the row (and delete the checkout the fork recreates) is refused while the launch prepares", async () => {
      let removal: "refused" | "admitted" | undefined;
      const s = await setUp({
        // The removal would delete the checkout this fork just made.
        materialize: async (config) => {
          removal = await markForRemoval(config);
        },
      });

      await spawn(s.taskService);
      await s.launched;

      // Target assertion.
      expect(removal).toBe("refused");
      expect(findWorkspaceInConfig(s.config, CHILD)?.pendingRemoval).toBeUndefined();
      // The launch went on: its checkout belongs to the published row.
      expect(s.inits.length).toBe(1);
      expect(s.deleted.length).toBe(0);
      expect(await s.checkoutExists()).toBe(true);
    });

    test("a marker a failed removal left behind refuses the fork", async () => {
      const s = await setUp({
        // No live removal (no gate): the marker of a removal that crashed or could not clear it.
        beforeLaunch: (config) => editChild(config, { pendingRemoval: removalMarker() }),
      });

      await spawn(s.taskService);
      await s.launched;

      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "interrupted",
        "the refused launch to be recorded"
      );
      // Target assertion.
      expect(s.forks()).toBe(0);
      expect(findWorkspaceInConfig(s.config, CHILD)?.pendingRemoval).toBeDefined();
    });

    test("control: a removal after the launch settled is admitted", async () => {
      const s = await setUp();

      await spawn(s.taskService);
      await s.launched;
      // The launch ran to its end, so it no longer holds its lease.
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("running");
      expect(s.inits.length).toBe(1);

      expect(await markForRemoval(s.config)).toBe("admitted");
      expect(findWorkspaceInConfig(s.config, CHILD)?.pendingRemoval).toBeDefined();
    });

    test("a row the normalized registry drops but the raw config still lists keeps the checkout", async () => {
      let lossy = false;
      const s = await setUp({
        // After the fork the normalized view loses the row (e.g. two project buckets that
        // normalize to one path), so the launch finds no row and runs its cleanup.
        materialize: () => {
          lossy = true;
          return Promise.resolve();
        },
      });
      const realLoad = s.config.loadConfigOrDefault.bind(s.config);
      spyOn(s.config, "loadConfigOrDefault").mockImplementation((options) =>
        lossy ? { ...realLoad(options), projects: new Map() } : realLoad(options)
      );
      spyOn(s.config, "readPersistedWorkspaceIdSuperset").mockReturnValue(new Set([CHILD]));

      await spawn(s.taskService);
      await s.launched;

      expect(s.deleted.length).toBe(0);
      expect(await s.checkoutExists()).toBe(true);
    });

    test("an unreadable registry at the cleanup keeps the checkout", async () => {
      const controller = new AbortController();
      let corrupt = false;
      const s = await setUp({
        // The parent cancels after the fork, so the launch runs its cleanup.
        materialize: () => {
          controller.abort();
          corrupt = true;
          return Promise.resolve();
        },
      });
      const realLoad = s.config.loadConfigOrDefault.bind(s.config);
      spyOn(s.config, "loadConfigOrDefault").mockImplementation((options) => {
        if (!corrupt) return realLoad(options);
        // What an unreadable config.json does: a strict read throws, a lenient one reads empty.
        if (options?.throwOnError === true) {
          corrupt = false;
          throw new Error("config.json is unreadable");
        }
        return { ...realLoad(options), projects: new Map() };
      });

      await spawn(s.taskService, controller.signal);
      await s.launched;

      expect(findWorkspaceInConfig(s.config, CHILD)).toBeDefined();
      expect(s.deleted.length).toBe(0);
      expect(await s.checkoutExists()).toBe(true);
    });

    test("control: a launch cancelled after the fork keeps the checkout of its published row", async () => {
      const controller = new AbortController();
      const s = await setUp({
        materialize: () => {
          controller.abort();
          return Promise.resolve();
        },
      });

      await spawn(s.taskService, controller.signal);
      await s.launched;

      // The row stays (interrupted, resumable), so its checkout must stay too.
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
      expect(s.deleted.length).toBe(0);
      expect(await s.checkoutExists()).toBe(true);
    });
  });

  // The queue drain takes the launch lease before its CAS. A live mutation gate refuses it and the
  // task stays queued; the gate's release schedules no drain (another backend's least of all), so
  // the drain retries after QUEUED_LAUNCH_LEASE_RETRY_MS.
  describe("a queued task left behind a mutation gate launches once the gate is released", () => {
    test.each([
      ["this backend's", false],
      ["another backend's", true],
    ])("%s gate", async (_label, foreign) => {
      const s = await setUp();
      await spawn(s.taskService);
      await s.launched;
      expect(s.inits.length).toBe(1);
      // A relaunch through the queue (as after startup recovery requeued it).
      await editChild(s.config, { taskStatus: "queued" });

      const gateConfig = foreign ? await createTestConfig(rootDir) : s.config;
      const release = await workspaceUseLeasesFor(gateConfig).acquireMutationGate([CHILD], {
        hasRunningBackgroundProcesses: () => Promise.resolve(false),
      });
      await s.taskService.maybeStartQueuedTasks();
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("queued");
      await release();

      // No queue event follows the release: only the retry launches it.
      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "running",
        "the retried drain to launch the task",
        4_000
      );
      // Exactly one more launch.
      expect(s.inits.length).toBe(2);
    });
  });

  // A second backend starts up on the same root while the launch prepares the checkout. Its startup
  // recovery requeued every `starting` row no backend held a use lease on, and preparation held
  // none, so it relaunched the task: two launches prepared one checkout and could both send the
  // brief. The launch lease is published before the row becomes `starting`.
  describe("a second backend's startup leaves a launch being prepared alone", () => {
    async function backendB() {
      const configB = await createTestConfig(rootDir);
      const { workspaceService, resumeStream } = createWorkspaceServiceMocks();
      const { taskService } = createTaskServiceHarness(configB, { workspaceService });
      // Pass-through: backend B's launch prepares the checkout for real; this counts its tries.
      const internals = taskService as unknown as Internals;
      const realMaterialize = internals.materializeReservedTaskWorkspace.bind(taskService);
      let materialized = 0;
      spyOn(internals, "materializeReservedTaskWorkspace").mockImplementation((...args) => {
        materialized++;
        return realMaterialize(...args);
      });
      return { taskService, resumeStream, materialized: () => materialized };
    }

    test("startup recovery during the fork", async () => {
      let b: Awaited<ReturnType<typeof backendB>> | undefined;
      let reservedAttempt: string | undefined;
      const s = await setUp({
        materialize: async (config) => {
          reservedAttempt = findWorkspaceInConfig(config, CHILD)?.taskAttemptId;
          b = await backendB();
          await b.taskService.recoverInterruptedTasks();
          await b.taskService.queueDrainSettled();
        },
      });

      await spawn(s.taskService);
      await s.launched;

      expect(reservedAttempt).toBeDefined();
      // Target assertion: backend B never prepares the checkout this launch is preparing.
      expect(b?.materialized()).toBe(0);
      // The row is still this launch's, so it went on to run.
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskAttemptId).toBe(reservedAttempt);
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("running");
      expect(s.sendMessage).toHaveBeenCalledTimes(1);
    });

    test("control: startup recovery after the launch died requeues its row", async () => {
      const s = await setUp();
      await spawn(s.taskService);
      await s.launched;
      // What a crash mid-launch leaves: the row `starting`, and no live launch lease.
      await editChild(s.config, { taskStatus: "starting" });

      const b = await backendB();
      await b.taskService.recoverInterruptedTasks();
      await b.taskService.queueDrainSettled();

      expect(b.materialized()).toBe(1);
      // Backend B relaunched the task (a resume: the brief was sent) in the checkout the dead
      // launch left.
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("running");
      expect(b.resumeStream).toHaveBeenCalledTimes(1);
      expect(s.forks()).toBe(1);
    });
  });

  // The launch's send accepts the brief into history, then either fails (path A: agentSession
  // returns Err once its rows are durable when a Stop makes its admission stale) or a Stop lands
  // before the `running` write (path B). Both keep taskPrompt (only `running` clears it). The
  // parent's reawakening prepended that kept prompt, so the child got its brief twice. Now the
  // brief send carries the id the row keeps (taskPromptSendId), and the reawakening drops a kept
  // prompt whose id a history row carries.
  describe("the initial brief reaches the child once", () => {
    type LaunchSend = "accept-then-fail" | "accept" | "accept-then-stop";

    /** `idOnly`: the brief's row names its id without a digest, so it proves no payload. */
    async function reawakenAfterLaunch(
      launchSend: LaunchSend,
      rowProof: "digest" | "idOnly" = "digest"
    ) {
      const sent: string[] = [];
      const box: {
        appendBrief: (internal?: SendMessageInternalOptions) => Promise<void>;
        config?: Config;
      } = { appendBrief: () => Promise.resolve() };
      const s = await setUp({
        send: async (_workspaceId, message, _options, internal) => {
          sent.push(message);
          if (sent.length > 1) return Ok(undefined);
          await box.appendBrief(internal);
          if (launchSend === "accept-then-fail") {
            return Err(
              createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE)
            );
          }
          // What a Stop persists first, after the send returned and before `running`.
          if (launchSend === "accept-then-stop") {
            if (box.config == null) throw new Error("config is set before the launch");
            await editChild(box.config, { taskStatus: "interrupted" });
          }
          return Ok(undefined);
        },
      });
      box.config = s.config;
      // The brief's row as AgentSession publishes it: it carries the send's ids and digests.
      box.appendBrief = async (internal) => {
        const identities = internal?.sendIdentities ?? [];
        const appended = await s.historyService.appendToHistory(
          CHILD,
          createMuxMessage(
            "launch-brief",
            "user",
            BRIEF,
            identities.length > 0
              ? {
                  sendIds: identities.map((identity) => identity.id),
                  ...(rowProof === "digest"
                    ? {
                        sendDigests: Object.fromEntries(
                          identities.map((identity) => [identity.id, identity.digest])
                        ),
                      }
                    : {}),
                }
              : {}
          )
        );
        expect(appended.success).toBe(true);
      };

      await spawn(s.taskService);
      await s.launched;
      return { s, sent };
    }

    /** The agent message a reawakening prompt names: its payload row in the child's history. */
    async function namedAgentMessage(
      s: Awaited<ReturnType<typeof setUp>>,
      prompt: string | undefined
    ): Promise<string | undefined> {
      const history = await s.historyService.getHistoryFromLatestBoundary(CHILD);
      assert(history.success);
      const payload = history.data.find((row) => prompt?.includes(row.id) === true);
      return payload == null ? undefined : getAuthenticAgentPeerPayload(payload)?.envelope.message;
    }

    async function reawaken(
      s: Awaited<ReturnType<typeof setUp>>,
      sent: string[],
      launchSend: LaunchSend
    ) {
      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "interrupted",
        "the interrupted launch to be recorded"
      );
      if (launchSend === "accept-then-fail") await s.launchFailureRecorded;
      expect(await s.briefsInHistory()).toBe(1);
      // The kept brief: what a reawakening would prepend.
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskPrompt).toBe(BRIEF);

      const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
        ROOT,
        CHILD,
        "Keep going",
        "tool-end"
      );

      expect(reawakened).toMatchObject({ success: true });
      return (await s.briefsInHistory()) + sent.slice(1).filter((m) => m.includes(BRIEF)).length;
    }

    test("reawakening after a launch whose send failed after accepting the brief (path A)", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept-then-fail");

      const copies = await reawaken(s, sent, "accept-then-fail");

      // Target assertion.
      expect(copies).toBe(1);
      // The launch's brief is its own row: on-send compaction would fold it into a follow-up
      // dispatched later without its id.
      const launchInternal = (s.sendMessage as unknown as { mock: { calls: unknown[][] } }).mock
        .calls[0]?.[3] as SendMessageInternalOptions | undefined;
      expect(launchInternal?.skipOnSendCompaction).toBe(true);
      expect(sent.length).toBe(2);
      expect(await namedAgentMessage(s, sent[1])).toBe("Keep going");
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskPrompt).toBeUndefined();
    });

    test("reawakening after a Stop that landed between an accepted launch send and running (path B)", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept-then-stop");

      const copies = await reawaken(s, sent, "accept-then-stop");

      expect(copies).toBe(1);
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskPrompt).toBeUndefined();
    });

    test("a kept brief that never reached history is still prepended on reawakening", async () => {
      // The launch send fails before any row is written: only the reawakening can deliver it.
      const sent: string[] = [];
      const s = await setUp({
        send: (_workspaceId, message) => {
          sent.push(message);
          return Promise.resolve(
            sent.length === 1
              ? Err(createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE))
              : Ok(undefined)
          );
        },
      });
      await spawn(s.taskService);
      await s.launched;
      await s.launchFailureRecorded;
      expect(await s.briefsInHistory()).toBe(0);

      const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
        ROOT,
        CHILD,
        "Keep going",
        "tool-end"
      );

      expect(reawakened).toMatchObject({ success: true });
      expect(sent.slice(1).filter((m) => m.includes(BRIEF)).length).toBe(1);
    });

    test("a row that names the brief's id but proves no payload does not drop the brief", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept-then-fail", "idOnly");
      await s.launchFailureRecorded;

      const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
        ROOT,
        CHILD,
        "Keep going",
        "tool-end"
      );

      expect(reawakened).toMatchObject({ success: true });
      // Sent again: only a row that proves the brief's payload drops the kept prompt.
      expect(sent.slice(1).filter((m) => m.includes(BRIEF)).length).toBe(1);
    });

    test("a launch still in flight elsewhere keeps the brief: its rows can still be rolled back", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept-then-fail");
      await s.launchFailureRecorded;
      // Another backend's launch of this task (its Stop may still roll the brief's row back).
      const lease = await workspaceUseLeasesFor(await createTestConfig(rootDir)).hold(
        CHILD,
        "launch"
      );
      try {
        const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
          ROOT,
          CHILD,
          "Keep going",
          "tool-end"
        );

        expect(reawakened).toMatchObject({ success: true });
        // Not dropped while the lease is held: sent again rather than lost.
        expect(sent.slice(1).filter((m) => m.includes(BRIEF)).length).toBe(1);
      } finally {
        await lease.release();
      }
    });

    test("upgrade: a kept brief without a send id (an older build's row) is still prepended", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept-then-fail");
      await s.launchFailureRecorded;
      // Written before brief send ids: no row proves acceptance, and text never does.
      await editChild(s.config, { taskPromptSendId: undefined });

      const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
        ROOT,
        CHILD,
        "Keep going",
        "tool-end"
      );

      expect(reawakened).toMatchObject({ success: true });
      expect(sent.slice(1).filter((m) => m.includes(BRIEF)).length).toBe(1);
    });

    // #5544: the reactivation that prepends the kept brief is a send of its own. It can make its
    // row durable and still return Err, as the launch's send can (path A). The brief must then be
    // recognized on that row too, or the next reawakening prepends it again.
    // `otherBackend`: another backend's turn runs the send that wrote the reawakening's row. While
    // that turn runs, a Stop there can still roll the row back ("turn"). "rolledBack": it rolled
    // the row back and ended right after this backend's lookup saw the row.
    for (const otherBackend of ["none", "turn", "rolledBack"] as const) {
      test(`a reawakening whose send accepted the kept brief and then failed does not send it again (#5544)${otherBackend === "none" ? "" : `, unless another backend's turn may roll the row back (${otherBackend})`}`, async () => {
        const sent: string[] = [];
        const internals: Array<SendMessageInternalOptions | undefined> = [];
        const box: { history?: Awaited<ReturnType<typeof setUp>>["historyService"] } = {};
        const s = await setUp({
          send: async (_workspaceId, message, _options, internal) => {
            sent.push(message);
            internals.push(internal);
            // The launch's send fails before any row: the brief is kept for a reawakening.
            if (sent.length === 1) {
              return Err(
                createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE)
              );
            }
            if (sent.length > 2) return Ok(undefined);
            // The first reawakening: its row becomes durable as AgentSession publishes it (with the
            // send's ids and digests), then the send fails.
            const identities = internal?.sendIdentities ?? [];
            if (box.history == null) throw new Error("history is set before the reawakening");
            const appended = await box.history.appendToHistory(
              CHILD,
              createMuxMessage(
                "reawakening",
                "user",
                message,
                identities.length > 0
                  ? {
                      sendIds: identities.map((identity) => identity.id),
                      sendDigests: Object.fromEntries(
                        identities.map((identity) => [identity.id, identity.digest])
                      ),
                    }
                  : {}
              )
            );
            expect(appended.success).toBe(true);
            return Err(createUnknownSendMessageError("the stream failed to start"));
          },
        });
        box.history = s.historyService;
        await spawn(s.taskService);
        await s.launched;
        await s.launchFailureRecorded;
        expect(await s.briefsInHistory()).toBe(0);

        const first = await s.taskService.sendMessageToDescendantAgentTask(
          ROOT,
          CHILD,
          "Keep going",
          "tool-end"
        );
        expect(first).toMatchObject({ success: false });
        expect(await s.briefsInHistory()).toBe(1);

        const turn =
          otherBackend === "turn"
            ? await workspaceUseLeasesFor(await createTestConfig(rootDir)).hold(CHILD, "turn")
            : undefined;
        if (otherBackend === "rolledBack") {
          const leases = workspaceUseLeasesFor(s.config);
          const realIsHeld = leases.isHeld.bind(leases);
          spyOn(leases, "isHeld").mockImplementation(async (id, kind) => {
            if (kind !== "turn") return realIsHeld(id, kind);
            // The other backend's Stop rolled the row back, then its turn ended.
            const deleted = await s.historyService.deleteMessages(CHILD, ["reawakening"]);
            expect(deleted.success).toBe(true);
            return false;
          });
        }
        let second: Awaited<ReturnType<typeof s.taskService.sendMessageToDescendantAgentTask>>;
        try {
          second = await s.taskService.sendMessageToDescendantAgentTask(
            ROOT,
            CHILD,
            "Again",
            "tool-end"
          );
        } finally {
          await turn?.release();
        }

        expect(second).toMatchObject({ success: true });
        expect(sent.length).toBe(3);
        expect(await namedAgentMessage(s, sent[2])).toBe("Again");
        if (otherBackend !== "none") {
          // The brief stays and is sent again: never lost.
          expect(sent[2]).toContain(BRIEF);
          return;
        }
        // Target assertion.
        expect(sent[2]).not.toContain(BRIEF);
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskPrompt).toBeUndefined();
        // The reawakening's brief is its own row, as the launch's: on-send compaction would fold it
        // into a follow-up dispatched later without its id.
        expect(internals[1]?.skipOnSendCompaction).toBe(true);
      });
    }

    // #5544 follow-up: the same path through a real AgentSession over the real HistoryService. The
    // user's Stop lands after the launch's brief row is on disk and before the session accepts the
    // turn, so the session rolls the row back. The kept brief must reach history once, through the
    // reawakening.
    test("real session: a Stop that rolls back the launch's brief row leaves the brief to the reawakening, once", async () => {
      const box: { session?: AgentSession; stop?: Promise<unknown> } = {};
      const s = await setUp({
        // A thin WorkspaceHost: the real session accepts or refuses each send.
        send: (_workspaceId, message, options, internal) => {
          if (box.session == null) throw new Error("the session exists before the launch");
          return box.session
            .sendMessage(message, options as SendMessageOptions, {
              acceptanceOrigin: internal?.acceptanceOrigin ?? "automatic",
              agentInitiated: internal?.agentInitiated,
              sendIdentities: internal?.sendIdentities,
              skipOnSendCompaction: internal?.skipOnSendCompaction,
              admissionStale: internal?.admissionStale,
              startStreamInBackground: true,
              onAccepted: internal?.onAccepted,
              onCanceled: internal?.onCanceled,
              onAcceptedPreStreamFailure: internal?.onAcceptedPreStreamFailure,
            })
            .then((result) => (result.success ? Ok(undefined) : result));
        },
      });
      const aiEmitter = new EventEmitter();
      const harness = await createAgentSessionHarness({
        workspaceId: CHILD,
        config: s.config,
        historyService: s.historyService,
        aiEmitter,
        aiServiceOverrides: {
          streamMessage: mock(() =>
            Promise.resolve(
              Ok({
                messageId: "assistant-1",
                completion: Promise.resolve({ status: "completed" } as TurnCompletion),
              })
            )
          ),
        },
      });
      box.session = harness.session;
      try {
        const internals = s.taskService as unknown as {
          isWorkspaceStopInProgress: (id: string) => boolean;
        };
        const realPublish = s.historyService.acceptCompactionReplacement.bind(s.historyService);
        spyOn(s.historyService, "acceptCompactionReplacement").mockImplementation(
          async (...args) => {
            const published = await realPublish(...args);
            if (args[0] === CHILD && box.stop == null) {
              // The brief's row is on disk: the user's Stop lands now.
              box.stop = s.taskService.stopDescendantAgentTask(ROOT, CHILD);
              await waitUntil(
                () => internals.isWorkspaceStopInProgress(CHILD),
                "the Stop to latch the child"
              );
            }
            return published;
          }
        );

        // A loaded runner's disk: the Stop's settlement receipt lands late. A resolved Stop must
        // still mean the child accepts a message at once (#6727, after the #6677 flake).
        const realWriteReceipt = attemptSettlements.writeSubagentAttemptSettlementReceipt;
        spyOn(attemptSettlements, "writeSubagentAttemptSettlementReceipt").mockImplementation(
          async (params) => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return realWriteReceipt(params);
          }
        );

        await spawn(s.taskService);
        await s.launched;
        await s.launchFailureRecorded;
        await box.stop;
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");
        // The session rolled the launch's row back: the brief is kept for the reawakening.
        expect(await s.briefsInHistory()).toBe(0);
        expect(findWorkspaceInConfig(s.config, CHILD)?.taskPrompt).toBe(BRIEF);

        const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
          ROOT,
          CHILD,
          "Keep going",
          "tool-end"
        );

        expect(reawakened).toMatchObject({ success: true });
        expect(await s.briefsInHistory()).toBe(1);
      } finally {
        await harness.session.dispose();
      }
    });

    test("control: a launch whose send succeeded does not resend the brief when a Stop and a message reawaken the child", async () => {
      const { s, sent } = await reawakenAfterLaunch("accept");
      await waitUntil(
        () => findWorkspaceInConfig(s.config, CHILD)?.taskStatus === "running",
        "the launch to start the child"
      );
      // The user Stops the running child, so the parent's message reawakens it.
      expect((await s.taskService.stopDescendantAgentTask(ROOT, CHILD)).success).toBe(true);
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskStatus).toBe("interrupted");

      const reawakened = await s.taskService.sendMessageToDescendantAgentTask(
        ROOT,
        CHILD,
        "Keep going",
        "tool-end"
      );

      expect(reawakened).toMatchObject({ success: true });
      const copies =
        (await s.briefsInHistory()) + sent.slice(1).filter((m) => m.includes(BRIEF)).length;
      expect(copies).toBe(1);
    });
  });
});

type ChildRow = NonNullable<ReturnType<typeof findWorkspaceInConfig>>;

async function editChild(config: Config, patch: Partial<ChildRow>): Promise<void> {
  await config.editConfig((cfg) => {
    for (const project of cfg.projects.values()) {
      const ws = project.workspaces.find((w) => w.id === CHILD);
      if (ws != null) Object.assign(ws, patch);
    }
    return cfg;
  });
}

/**
 * The first steps of WorkspaceService.remove: it takes the task's mutation gate, then claims its
 * marker (and goes on to delete the checkout). A live use lease makes the gate refuse.
 */
async function markForRemoval(config: Config): Promise<"refused" | "admitted"> {
  let release: () => Promise<void>;
  try {
    release = await workspaceUseLeasesFor(config).acquireMutationGate([CHILD], {
      hasRunningBackgroundProcesses: () => Promise.resolve(false),
    });
  } catch (error) {
    if (!(error instanceof WorkspaceBusyError)) throw error;
    return "refused";
  }
  try {
    await editChild(config, { pendingRemoval: removalMarker() });
  } finally {
    await release();
  }
  return "admitted";
}

/** Another live process's marker (pid 1), so no self-heal takes it over. */
function removalMarker(): NonNullable<ChildRow["pendingRemoval"]> {
  const identity = { birth: null, bootId: null, pidNs: null, machineId: null };
  return {
    removalId: "removal",
    instanceId: "other",
    pid: 1,
    identity: { ...identity, platform: process.platform, hostname: null },
    at: new Date().toISOString(),
  };
}

async function waitUntil(
  condition: () => boolean,
  label: string,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Runs `then` each time the launch's private step `method` returns. */
function armAfter(taskService: TaskService, method: string, then: () => void): void {
  const internals = taskService as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = internals[method].bind(taskService);
  spyOn(internals, method).mockImplementation(async (...args: unknown[]) => {
    const result = await real(...args);
    then();
    return result;
  });
}
