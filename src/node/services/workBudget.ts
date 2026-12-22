import * as path from "node:path";
import { z } from "zod";

import assert from "@/common/utils/assert";
import { getTotalCost, sumUsageHistory } from "@/common/utils/tokens/usageAggregator";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type { StepCostListener } from "@/node/services/turnEngine/types";
import type { HostClock } from "@/node/utils/hostClock";

const WORK_BUDGET_FILE_NAME = "work-budget.json";
const MS_PER_MINUTE = 60_000;

/** Limits plus a starting point. Spend is derived from the usage ledgers, never stored here. */
const WorkBudgetRecordSchema = z
  .object({
    version: z.literal(1),
    limitUsd: z.number().positive().nullable(),
    startedAtMs: z.number(),
    deadlineMs: z.number().nullable(),
    baselineUsd: z.number(),
  })
  .refine((record) => record.limitUsd != null || record.deadlineMs != null);

type WorkBudgetRecord = z.infer<typeof WorkBudgetRecordSchema>;

/** From the least left to the most; a budget is at the first level its smallest share fits. */
const WORK_BUDGET_LEVELS = [
  {
    level: "used_up",
    maxShareLeft: 0,
    hint: "The budget is used up: leave the work in a working state, then report what is done and what was cut.",
  },
  {
    level: "low",
    maxShareLeft: 0.3,
    hint: "Finish and check the main thing asked for; start nothing new.",
  },
  { level: "ok", maxShareLeft: Infinity, hint: null },
] as const;

type WorkBudgetLevelRow = (typeof WORK_BUDGET_LEVELS)[number];

/** A limit that is not set has null for both of its values. */
export interface WorkBudgetStatus {
  spentUsd: number | null;
  limitUsd: number | null;
  minutesLeft: number | null;
  limitMinutes: number | null;
  minutesSpent: number;
  level: WorkBudgetLevelRow["level"];
}

function shareLeft(left: number, limit: number): number {
  return left <= 0 ? 0 : left / limit;
}

function levelRowFor(share: number): WorkBudgetLevelRow {
  const row = WORK_BUDGET_LEVELS.find((candidate) => share <= candidate.maxShareLeft);
  assert(row != null, "the last budget level admits every share");
  return row;
}

function timeStatusOf(
  { startedAtMs, deadlineMs }: WorkBudgetRecord,
  nowMs: number
): Pick<WorkBudgetStatus, "minutesLeft" | "limitMinutes"> {
  if (deadlineMs == null) return { minutesLeft: null, limitMinutes: null };
  return {
    minutesLeft: Math.max(0, deadlineMs - nowMs) / MS_PER_MINUTE,
    limitMinutes: (deadlineMs - startedAtMs) / MS_PER_MINUTE,
  };
}

function statusOf(record: WorkBudgetRecord, spentUsd: number, nowMs: number): WorkBudgetStatus {
  const { limitUsd } = record;
  const { minutesLeft, limitMinutes } = timeStatusOf(record, nowMs);
  const shares = [
    ...(limitUsd == null ? [] : [shareLeft(limitUsd - spentUsd, limitUsd)]),
    ...(minutesLeft == null || limitMinutes == null ? [] : [shareLeft(minutesLeft, limitMinutes)]),
  ];
  return {
    spentUsd: limitUsd == null ? null : spentUsd,
    limitUsd,
    minutesLeft,
    limitMinutes,
    minutesSpent: Math.max(0, nowMs - record.startedAtMs) / MS_PER_MINUTE,
    level: levelRowFor(Math.min(...shares)).level,
  };
}

/**
 * The status line the model reads: the limits that are set, then what the level asks for. Without a
 * time limit it shows the time taken: a long wait costs no dollars, so nothing else would show it.
 */
export function formatWorkBudgetLine(status: WorkBudgetStatus): string {
  const { spentUsd, limitUsd, minutesLeft, limitMinutes, minutesSpent, level } = status;
  const left = [
    ...(spentUsd == null || limitUsd == null
      ? []
      : [`$${Math.max(0, limitUsd - spentUsd).toFixed(2)} of $${limitUsd.toFixed(2)} left`]),
    minutesLeft == null || limitMinutes == null
      ? `${Math.floor(minutesSpent)} min so far`
      : `${Math.ceil(minutesLeft)} of ${Math.ceil(limitMinutes)} min left`,
  ];
  const hint = WORK_BUDGET_LEVELS.find((row) => row.level === level)?.hint;
  return `Budget: ${left.join(", ")}.${hint == null ? "" : ` ${hint}`}`;
}

/** ToolConfiguration.workBudget: the budget, and what decides whether this turn may set one. */
export interface WorkBudgetToolContext {
  budget: WorkBudget;
  /** The user's own message started the turn: an agent must not set or raise its own limit. */
  startedByUser: boolean;
  /** The turn's model has prices; without them its spend reads as $0. */
  modelPriced: boolean;
}

/**
 * The spending and time limit the user gave the agent for its work in one workspace. It only
 * informs the agent (work-budget experiment): nothing stops when it is used up.
 */
export class WorkBudget implements StepCostListener {
  private readonly filePath: string;
  /**
   * Costs of the turn's steps that the ledger does not have yet, oldest first. Usually only the
   * step whose tools run now, but the SDK can end the next model call, and run its tools, before
   * the previous finish-step is recorded.
   */
  private unrecordedStepsUsd: readonly number[] = [];

  constructor(
    private readonly deps: {
      workspaceId: string;
      workspaceSessionDir: string;
      files: SessionFiles;
      usage: Pick<SessionUsageService, "getSessionUsage" | "getOpenSubagentUsage">;
      clock: HostClock;
    }
  ) {
    this.filePath = path.join(deps.workspaceSessionDir, WORK_BUDGET_FILE_NAME);
  }

  attemptStarted(): void {
    this.unrecordedStepsUsd = [];
  }

  modelCallEnded(costUsd: number): void {
    this.unrecordedStepsUsd = [...this.unrecordedStepsUsd, costUsd];
  }

  stepRecorded(): void {
    this.unrecordedStepsUsd = this.unrecordedStepsUsd.slice(1);
  }

  /** Replaces any current budget; both limits count from now. */
  async set(limits: { usd: number | null; minutes: number | null }): Promise<void> {
    assert(limits.usd != null || limits.minutes != null, "a work budget needs a limit");
    const baselineUsd = limits.usd == null ? 0 : await this.totalSpendUsd();
    const startedAtMs = this.deps.clock.nowMs();
    const record: WorkBudgetRecord = {
      version: 1,
      limitUsd: limits.usd,
      startedAtMs,
      deadlineMs: limits.minutes == null ? null : startedAtMs + limits.minutes * MS_PER_MINUTE,
      baselineUsd,
    };
    await this.deps.files.promises.mkdir(this.deps.workspaceSessionDir, { recursive: true });
    await this.deps.files.writeFileAtomic(this.filePath, JSON.stringify(record, null, 2));
  }

  /** Null without a budget. Rejects when the spend cannot be read. */
  async status(): Promise<WorkBudgetStatus | null> {
    const record = await this.read();
    return record == null ? null : this.statusOfRecord(record);
  }

  /**
   * Ends a used-up budget when the user sends a new message: the next piece of work is not held
   * to it. The message that set the budget is older than it, so a retry of it ends nothing.
   */
  async endIfUsedUp(userMessageAtMs: number): Promise<void> {
    const record = await this.read();
    if (record == null || userMessageAtMs <= record.startedAtMs) return;
    if ((await this.statusOfRecord(record)).level !== "used_up") return;
    await this.deps.files.promises.rm(this.filePath, { force: true });
  }

  private async statusOfRecord(record: WorkBudgetRecord): Promise<WorkBudgetStatus> {
    // Only a dollar limit pays for the ledger reads: this runs after every tool call.
    const spentUsd =
      record.limitUsd == null ? 0 : Math.max(0, (await this.totalSpendUsd()) - record.baselineUsd);
    return statusOf(record, spentUsd, this.deps.clock.nowMs());
  }

  /** What this workspace and its open sub-agents cost so far, the step in progress included. */
  private async totalSpendUsd(): Promise<number> {
    for (;;) {
      const unrecorded = this.unrecordedStepsUsd;
      const recordedUsd = await this.recordedSpendUsd();
      // A step that moved into the ledger during the read could be in both or in neither.
      if (unrecorded === this.unrecordedStepsUsd) {
        return unrecorded.reduce((total, costUsd) => total + costUsd, recordedUsd);
      }
    }
  }

  /** The ledgers' total: every finished step, running streams included. */
  private async recordedSpendUsd(): Promise<number> {
    const { workspaceId, usage } = this.deps;
    // In this order, a sub-agent whose cost moves into this ledger between the two reads is missed
    // once. The other order would count it twice and could report a budget as used up too early.
    const own = await usage.getSessionUsage(workspaceId, { includeLiveStreams: true });
    const { children } = await usage.getOpenSubagentUsage(workspaceId);
    return [own, ...Object.values(children)].reduce(
      (total, ledger) =>
        total + (getTotalCost(sumUsageHistory(Object.values(ledger?.byModel ?? {}))) ?? 0),
      0
    );
  }

  /** Self-healing: a missing, unreadable or malformed file is no budget. */
  private async read(): Promise<WorkBudgetRecord | null> {
    try {
      const text = await this.deps.files.promises.readFile(this.filePath, "utf-8");
      return WorkBudgetRecordSchema.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }
}
