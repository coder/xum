/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/require-await */
import { describe, expect, test } from "bun:test";

import { Err, Ok } from "@/common/types/result";
import type { WorkspaceTurnTaskHandleRecord } from "@/node/services/taskHandleStore";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import { WorkflowRunner } from "./WorkflowRunner";
import { WorkflowRunStore } from "./WorkflowRunStore";
import type { WorkflowStepTurnHost, WorkflowStepTurnManager } from "./WorkflowStepTurns";
import { WorkflowTaskServiceAdapter } from "./WorkflowTaskServiceAdapter";

const OWNER = "workspace-1";
const RUN_ID = "wfr_slots";
const SOURCE = `export default function workflow({ agent, parallel }) {
  const results = parallel([
    () => agent("Slow", { id: "slow", timeout: { softMs: 1000, graceMs: 1000 } }),
    () => agent("Queued", { id: "queued" }),
  ]);
  return { reportMarkdown: results.join(" / ") };
}
`;
// How long a creation waits for the slot before it gives up.
const NO_SLOT_WITHIN_MS = 4_000;
// A wait bounded by a step's own timeout runs out at once; the run's bound (a day) never does.
const STEP_TIMEOUT_CEILING_MS = 60_000;

/**
 * Turns with one parallel slot. A step's turn never ends on its own, so a second creation waits
 * for the slot until the first turn is interrupted; a turn titled "queued" ends with its report
 * once it is created. `holdProvisioning` keeps the next creation between its slot and its turn.
 */
function createOneSlotTurns() {
  const events: string[] = [];
  const records = new Map<string, WorkspaceTurnTaskHandleRecord>();
  let freeSlot: () => void = () => undefined;
  const slotFree = new Promise<void>((resolve) => {
    freeSlot = resolve;
  });
  let provisioning: Promise<void> | undefined;
  let ids = 0;
  const claimSlot = (abortSignal: AbortSignal | undefined) =>
    new Promise<"free" | "none" | "aborted">((resolve) => {
      const timer = setTimeout(() => resolve("none"), NO_SLOT_WITHIN_MS);
      const settle = (slot: "free" | "aborted") => {
        clearTimeout(timer);
        resolve(slot);
      };
      void slotFree.then(() => settle("free"));
      abortSignal?.addEventListener("abort", () => settle("aborted"), { once: true });
    });
  const turns = {
    createWorkspaceTurnWhenSlotFree: async (args) => {
      const handleId = args.handleId ?? "wst_unnamed";
      if (records.size > 0) {
        events.push(`slot-wait:${args.title}`);
        const slot = await claimSlot(args.abortSignal);
        if (slot !== "free") return Err(`no slot (${slot})`);
      }
      await provisioning;
      events.push(`turn:${args.title}`);
      const ends = args.title === "queued";
      records.set(handleId, {
        kind: "workspace_turn",
        handleId,
        ownerWorkspaceId: OWNER,
        workspaceId: `target-${handleId}`,
        turnId: `turn-${handleId}`,
        status: ends ? "completed" : "running",
        ...(ends ? { reportMarkdown: "queued done" } : {}),
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        createdWorkspace: true,
        disposableWorkspace: true,
        title: args.title,
      });
      return Ok({
        taskId: handleId,
        kind: "workspace_turn" as const,
        status: "running" as const,
        workspaceId: `target-${handleId}`,
      });
    },
    waitForWorkspaceTurnCreation: (_handleId, creation) => creation,
    waitForWorkspaceTurn: async (handleId, options) => {
      const record = records.get(handleId);
      if (record == null) throw new Error("Workspace turn not found");
      if (record.status === "completed") {
        return {
          taskId: handleId,
          workspaceId: record.workspaceId,
          updatedAt: record.updatedAt,
          reportMarkdown: record.reportMarkdown ?? "",
        };
      }
      if (record.status === "interrupted") throw new Error("Workspace turn interrupted");
      if ((options.timeoutMs ?? 120_000) <= STEP_TIMEOUT_CEILING_MS) {
        throw new Error("Timed out waiting for workspace turn");
      }
      throw new Error("the turn has no end within the run's bound");
    },
    getWorkspaceTurnSnapshot: async (_owner, handleId) => records.get(handleId) ?? null,
    interruptWorkspaceTurn: async (_owner, handleId) => {
      const record = records.get(handleId);
      if (record == null) return Err("not found");
      events.push(`interrupt:${record.title ?? handleId}`);
      records.set(handleId, { ...record, status: "interrupted" });
      freeSlot();
      return Ok({ workspaceId: record.workspaceId });
    },
    tombstoneWorkspaceTurn: async () => Ok(undefined),
    listWorkspaceTurnTasks: async () => [...records.values()],
    resolveWorkspaceTurnPatchKey: async (_owner, taskId) => taskId,
  } satisfies WorkflowStepTurnManager;
  const host: WorkflowStepTurnHost = {
    turns,
    stepsRunOnTurns: () => true,
    readTurnStructuredOutput: async () => undefined,
    targetWorkflowRunId: () => RUN_ID,
    stopTargetDescendants: async () => undefined,
    newHandleId: () => `wst_turn${++ids}`,
  };
  const holdProvisioning = (): (() => void) => {
    const held = Promise.withResolvers<void>();
    provisioning = held.promise;
    return () => held.resolve();
  };
  return { host, events, holdProvisioning };
}

function adapterOn(host: WorkflowStepTurnHost): WorkflowTaskServiceAdapter {
  return new WorkflowTaskServiceAdapter({
    taskService: {
      create: async () => Err("a step on a turn creates no sub-agent"),
      waitForAgentReport: async () => ({ reportMarkdown: "unused" }),
      readAttemptOutcome: async () => ({ kind: "indeterminate" as const, reason: "unused" }),
      workflowStepTurnHost: () => host,
    },
    parentWorkspaceId: OWNER,
    workflowRunId: RUN_ID,
    defaultAgentId: "exec",
  });
}

describe("parallel steps on turns wider than the free slots", () => {
  test("a running step's timeout is observed while its sibling waits for a slot", async () => {
    using tmp = new DisposableTempDir("workflow-step-turn-slots");
    const store = new WorkflowRunStore({ sessionDir: tmp.path, staleLeaseMs: 100 });
    await store.createRun({
      id: RUN_ID,
      workspaceId: OWNER,
      workflow: { name: "slots", description: "Two steps", scope: "built-in", executable: true },
      source: SOURCE,
      args: {},
      agentOutputSchemaRequired: false,
      now: "2026-12-15T00:00:00.000Z",
    });
    const { host, events } = createOneSlotTurns();
    const runner = new WorkflowRunner({
      runStore: store,
      runtimeFactory: new QuickJSRuntimeFactory(),
      taskAdapter: adapterOn(host),
      runnerId: "runner-a",
    });

    await expect(runner.run(RUN_ID)).rejects.toThrow("exceeded its soft timeout");
    // The slow step timed out and was stopped while the queued step still waited for its slot.
    expect(events.slice(0, 3)).toEqual(["turn:slow", "slot-wait:queued", "interrupt:slow"]);
  }, 15_000);

  test("a step waiting for a slot reads as live, and stopping its run refuses it", async () => {
    const { host, events } = createOneSlotTurns();
    const adapter = adapterOn(host);
    await adapter.createAgentTasks([{ id: "slow", prompt: "Slow" }]);
    const [queued] = await adapter.createAgentTasks([{ id: "queued", prompt: "Queued" }]);

    // Its ID names no turn yet, and it is not gone: a runner must not tombstone it.
    expect(await adapter.readSettledAgentResult!(queued.taskId)).toEqual({
      kind: "live",
      executionId: queued.taskId,
    });
    await adapter.interruptRun();
    await expect(
      adapter.waitForAgentTask(queued.taskId, { id: "queued", prompt: "Queued" })
    ).rejects.toThrow("Workflow agent reservation failed");
    expect(events).toEqual(["turn:slow", "slot-wait:queued", "interrupt:slow"]);
  });

  test("a turn created after its run stopped is stopped by its creation", async () => {
    const { host, events, holdProvisioning } = createOneSlotTurns();
    const adapter = adapterOn(host);
    const provisioned = holdProvisioning();
    const run = new AbortController();
    const [step] = await adapter.createAgentTasks([{ id: "step", prompt: "Step" }], {
      abortSignal: run.signal,
    });

    // The run stops (through another adapter, which finds no turn yet) while the turn is made.
    run.abort();
    provisioned();
    await expect(
      adapter.waitForAgentTask(step.taskId, { id: "step", prompt: "Step" })
    ).rejects.toThrow("Task interrupted");
    expect(events).toEqual(["turn:step", "interrupt:step"]);
  });
});
