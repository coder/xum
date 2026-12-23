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
    /** The run stops by itself at the limit (`xum run --budget`). Absent reads as false. */
    enforced: z.boolean().optional(),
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

// "A ceiling, not a target": told to go on while budget remains, live runs kept tuning finished work
// for up to 40 minutes at no gain.
const PACING_GUIDANCE =
  "Tool results now show what is left. The budget is a ceiling, not a target. Get a working version early, then improve it only while that clearly helps. To fit, cut scope, not correctness. Finish what was asked, check it, and say what you cut.";

// A live run was stopped between two steps that each wrote a part of the program: the result did
// not compile.
const ENFORCED_GUIDANCE =
  "This run stops when the budget is used up, even in the middle of a step's work, so a working version must exist early and stay working.";

/** A limit that is not set has null for both of its values. */
export interface WorkBudgetStatus {
  spentUsd: number | null;
  limitUsd: number | null;
  minutesLeft: number | null;
  limitMinutes: number | null;
  minutesSpent: number;
  level: WorkBudgetLevelRow["level"];
  enforced: boolean;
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
    enforced: record.enforced === true,
  };
}

/**
 * What the dollars left buy if all of them go to output. The model cannot tell from dollars alone
 * whether its next step fits: one that writes a program takes 12,000 to 30,000 output tokens.
 */
function outputTokensLeft(leftUsd: number, outputUsdPerToken: number | null): string {
  if (outputUsdPerToken == null) return "";
  const tokens = Math.round(Number((leftUsd / outputUsdPerToken).toPrecision(2)));
  return tokens > 0 ? ` (at most about ${tokens.toLocaleString("en-US")} output tokens)` : "";
}

function dollarsLeft(
  { spentUsd, limitUsd }: WorkBudgetStatus,
  outputUsdPerToken: number | null
): string[] {
  if (spentUsd == null || limitUsd == null) return [];
  const leftUsd = Math.max(0, limitUsd - spentUsd);
  const tokens = outputTokensLeft(leftUsd, outputUsdPerToken);
  return [`$${leftUsd.toFixed(2)} of $${limitUsd.toFixed(2)} left${tokens}`];
}

/**
 * The status line the model reads: the limits that are set, then what the level asks for. Without a
 * time limit it shows the time taken: a long wait costs no dollars, so nothing else would show it.
 */
function formatWorkBudgetLine(status: WorkBudgetStatus, outputUsdPerToken: number | null): string {
  const { minutesLeft, limitMinutes, minutesSpent, level } = status;
  const left = [
    ...dollarsLeft(status, outputUsdPerToken),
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
  /** The run stops at its budget by itself (`xum run --budget`), so the agent cannot replace it. */
  enforced: boolean;
  /** The user's own message started the turn: an agent must not set or raise its own limit. */
  startedByUser: boolean;
  /** The turn's model has prices; without them its spend reads as $0. */
  modelPriced: boolean;
  /** What an output token of the turn's model costs; null when that price is unknown. */
  outputUsdPerToken: number | null;
}

/**
 * Whether the turn has the set_budget tool. A new budget in an enforced run would show more money
 * than the run may spend; live, its agents spent a call on finding that out.
 */
export function canSetWorkBudget(
  context: Pick<WorkBudgetToolContext, "enforced"> | undefined
): boolean {
  return context != null && !context.enforced;
}

/**
 * The spending and time limit the user gave the agent for its work in one workspace. It only
 * informs the agent: nothing here stops when it is used up. An enforced budget describes a limit
 * that something else enforces, such as the run of `xum run --budget`. Each turn has its own
 * instance, which all of the turn's attempts share.
 */
export class WorkBudget implements StepCostListener {
  private readonly filePath: string;
  /**
   * Costs of the turn's steps that the ledger does not have yet, oldest first. Usually only the
   * step whose tools run now, but the SDK can end the next model call, and run its tools, before
   * the previous finish-step is recorded.
   */
  private unrecordedStepsUsd: readonly number[] = [];
  private guidanceShown = false;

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
  async set(limits: {
    usd: number | null;
    minutes: number | null;
    enforced?: boolean;
  }): Promise<void> {
    assert(limits.usd != null || limits.minutes != null, "a work budget needs a limit");
    const baselineUsd = limits.usd == null ? 0 : await this.totalSpendUsd();
    const startedAtMs = this.deps.clock.nowMs();
    const record: WorkBudgetRecord = {
      version: 1,
      limitUsd: limits.usd,
      startedAtMs,
      deadlineMs: limits.minutes == null ? null : startedAtMs + limits.minutes * MS_PER_MINUTE,
      baselineUsd,
      enforced: limits.enforced,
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
   * What a tool result tells the model: the status line, and with the turn's first one how to pace
   * the work. An agent that did not set the budget itself has not read that, nor has one whose
   * earlier turns were compacted. The guidance is a string of its own, so the lines stay comparable
   * and an unchanged one is dropped.
   */
  async notes(outputUsdPerToken: number | null): Promise<string[]> {
    const status = await this.status();
    if (status == null) return [];
    const line = formatWorkBudgetLine(status, outputUsdPerToken);
    if (this.guidanceShown) return [line];
    this.guidanceShown = true;
    return [line, status.enforced ? `${PACING_GUIDANCE} ${ENFORCED_GUIDANCE}` : PACING_GUIDANCE];
  }

  /** Whether the current budget is one that the run enforces. */
  async isEnforced(): Promise<boolean> {
    return (await this.read())?.enforced === true;
  }

  /**
   * Ends a used-up budget when the user sends a new message: the next piece of work is not held
   * to it. The message that set the budget is older than it, so a retry of it ends nothing. An
   * enforced budget holds for the whole run, whose later messages (an approved plan, a request for
   * the structured result) are sent as the user's.
   */
  async endIfUsedUp(userMessageAtMs: number): Promise<void> {
    const record = await this.read();
    if (record == null || record.enforced === true) return;
    if (userMessageAtMs <= record.startedAtMs) return;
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
