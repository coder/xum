/**
 * Runs the host's schema checks in a worker thread with a time limit, so a schema or value a
 * model wrote (a workflow_run script's step schema, a child's agent_report) can neither stall the
 * host's event loop nor grow its memory without bound (Decision by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-14, Option A).
 *
 * - One check runs at a time; its limit starts when the worker takes it, so a check waiting
 *   behind a slow one is not charged for that one's time.
 * - A check past its limit, or one whose worker exits (a crash, the heap limit), fails closed
 *   with an error the model can act on. The host terminates that worker, and the next check
 *   starts a fresh one.
 * - Nothing checks in the worker's place, so a worker that cannot start (a script missing from
 *   the build, a load error) is logged as an error and fails every waiting check at once with
 *   its cause; the next check tries to start one again.
 * - Ajv keeps every validator it compiled until its instance goes, so the host counts the
 *   distinct schema texts each worker has checked and starts a fresh worker past
 *   JSON_SCHEMA_CHECK_MAX_SCHEMAS_PER_WORKER: no model-written schema compiles on the host.
 */
import { Worker } from "node:worker_threads";
import {
  JSON_SCHEMA_CHECK_MAX_SCHEMAS_PER_WORKER,
  JSON_SCHEMA_CHECK_TIMEOUT_MS,
  JSON_SCHEMA_CHECK_WORKER_HEAP_MB,
  JSON_SCHEMA_CHECK_WORKER_START_TIMEOUT_MS,
} from "@/common/constants/jsonSchema";
import type { JsonSchemaValidationError } from "@/common/utils/jsonSchemaSubset";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { resolveWorkerScriptPath } from "@/node/utils/workerScriptPath";
import {
  reportCheckOf,
  type JsonSchemaCheckOutcome,
  type JsonSchemaCheckRequest,
  type JsonSchemaCheckTask,
  type JsonSchemaCheckVerdict,
  type JsonSchemaCheckWorkerMessage,
  type JsonSchemaChecker,
  type JsonSchemaReportCheck,
} from "./jsonSchemaCheckTasks";

export type JsonSchemaCheckKind = JsonSchemaCheckTask["kind"];

/** What a check checks, as its errors name it: a report check checks a value. */
const CHECKED: Record<JsonSchemaCheckKind, string> = {
  schema: "the schema",
  value: "the value against its schema",
  report: "the value against its schema",
};

/** What the model can change so the check fits its limit. */
const SMALLER: Record<JsonSchemaCheckKind, string> = {
  schema:
    "Use a smaller or simpler schema (fewer properties, items or enum values, simpler patterns).",
  value: "Return a smaller value, or use a simpler schema (simpler patterns, fewer enum values).",
  report: "Return a smaller value, or use a simpler schema (simpler patterns, fewer enum values).",
};

/** The error of a check that ran past its limit. */
export function checkTimedOutError(
  kind: JsonSchemaCheckKind,
  limitMs: number
): JsonSchemaValidationError {
  return {
    path: "$",
    message: `Checking ${CHECKED[kind]} took longer than ${limitMs} ms, so the check was stopped. ${SMALLER[kind]}`,
  };
}

/** The error of a check whose worker exited while it ran, or was stopped. */
export function checkStoppedError(kind: JsonSchemaCheckKind): JsonSchemaValidationError {
  return {
    path: "$",
    message: `Checking ${CHECKED[kind]} stopped before it finished: the schema-check worker exited. Try again; if it fails again, ${SMALLER[kind].charAt(0).toLowerCase()}${SMALLER[kind].slice(1)}`,
  };
}

/**
 * The error of a check that could not run because the worker could not start: no change to the
 * schema or the value helps, so the model passes the cause on.
 */
export function checkUnavailableError(
  kind: JsonSchemaCheckKind,
  reason: string
): JsonSchemaValidationError {
  return {
    path: "$",
    message: `Checking ${CHECKED[kind]} could not run: the schema-check worker could not start (${reason}). Nothing was checked, so nothing was accepted. This is a fault in the Xum install, not in the schema or the value; tell the user.`,
  };
}

/** The schema-check worker, from the script that ships beside this module. */
export function startJsonSchemaCheckWorker(): Worker {
  return new Worker(resolveWorkerScriptPath(__filename, "jsonSchemaCheckWorker"), {
    resourceLimits: { maxOldGenerationSizeMb: JSON_SCHEMA_CHECK_WORKER_HEAP_MB },
  });
}

export interface BoundedJsonSchemaCheckerOptions {
  /** How long one check may run in the worker. */
  timeoutMs?: number;
  /** Distinct schema texts one worker checks before the host starts a fresh one. */
  maxSchemasPerWorker?: number;
  /** How long a fresh worker may take to say it is ready. */
  startTimeoutMs?: number;
  startWorker?: () => Worker;
}

interface QueuedCheck {
  task: JsonSchemaCheckTask;
  /** The compile cache's key for the task's schema (jsonSchemaSubset.ts compileSchema). */
  schemaText: string;
  settle: (outcome: JsonSchemaCheckOutcome) => void;
}

/** One worker, from its start to its exit. */
interface WorkerLife {
  worker: Worker;
  ready: boolean;
  /** The schema texts it has checked, which its compile cache may hold. */
  schemaTexts: Set<string>;
  startTimer: ReturnType<typeof setTimeout>;
}

interface RunningCheck {
  check: QueuedCheck;
  id: number;
  life: WorkerLife;
  timer: ReturnType<typeof setTimeout>;
}

function refused(error: JsonSchemaValidationError): JsonSchemaCheckOutcome {
  return { validation: { success: false, errors: [error] } };
}

/** A schema text no other check shares: one JSON cannot encode (a cycle, a BigInt). */
let unencodableSchemas = 0;
function schemaTextOf(schema: unknown): string {
  try {
    return JSON.stringify(schema) ?? "undefined";
  } catch {
    return `\0unencodable:${++unencodableSchemas}`;
  }
}

export class BoundedJsonSchemaChecker implements JsonSchemaChecker {
  private readonly timeoutMs: number;
  private readonly maxSchemasPerWorker: number;
  private readonly startTimeoutMs: number;
  private readonly startWorker: () => Worker;
  private readonly queue: QueuedCheck[] = [];
  private life: WorkerLife | null = null;
  private running: RunningCheck | null = null;
  private nextId = 1;
  private disposed = false;

  constructor(options: BoundedJsonSchemaCheckerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? JSON_SCHEMA_CHECK_TIMEOUT_MS;
    this.maxSchemasPerWorker =
      options.maxSchemasPerWorker ?? JSON_SCHEMA_CHECK_MAX_SCHEMAS_PER_WORKER;
    this.startTimeoutMs = options.startTimeoutMs ?? JSON_SCHEMA_CHECK_WORKER_START_TIMEOUT_MS;
    this.startWorker = options.startWorker ?? startJsonSchemaCheckWorker;
  }

  async checkSchema(
    schema: unknown,
    options: { requireObjectSchema: boolean }
  ): Promise<JsonSchemaCheckVerdict> {
    const task: JsonSchemaCheckTask = {
      kind: "schema",
      schema,
      requireObjectSchema: options.requireObjectSchema,
    };
    return (await this.check(task)).validation;
  }

  async checkValue(schema: unknown, value: unknown): Promise<JsonSchemaCheckVerdict> {
    return (await this.check({ kind: "value", schema, value })).validation;
  }

  /** Normalizes `value` for the host check of `schema`, then checks it. */
  async checkReport(schema: unknown, value: unknown): Promise<JsonSchemaReportCheck> {
    return reportCheckOf(value, await this.check({ kind: "report", schema, value }));
  }

  /** Fails every check not yet answered and stops the worker. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const running = this.running;
    this.running = null;
    if (running != null) {
      clearTimeout(running.timer);
      running.check.settle(refused(checkStoppedError(running.check.task.kind)));
    }
    this.failQueued((kind) => refused(checkStoppedError(kind)));
    const life = this.life;
    this.life = null;
    if (life == null) return;
    clearTimeout(life.startTimer);
    await life.worker.terminate().catch((error: unknown) => {
      log.debug("[JsonSchemaCheck] Worker terminate failed", { error: getErrorMessage(error) });
    });
  }

  private check(task: JsonSchemaCheckTask): Promise<JsonSchemaCheckOutcome> {
    if (this.disposed) return Promise.resolve(refused(checkStoppedError(task.kind)));
    return new Promise((settle) => {
      this.queue.push({ task, schemaText: schemaTextOf(task.schema), settle });
      this.runNext();
    });
  }

  /** Posts the next queued check once the worker is idle and ready, starting one if needed. */
  private runNext(): void {
    const next = this.queue[0];
    if (this.running != null || next == null) return;
    this.retireIfFull(next.schemaText);
    const life = this.life ?? this.start();
    // A worker still starting takes the check when it says it is ready.
    if (life?.ready !== true) return;
    this.queue.shift();
    this.post(life, next);
  }

  /** Retires the worker when `schemaText` would be one distinct schema past its limit. */
  private retireIfFull(schemaText: string): void {
    const life = this.life;
    if (
      life != null &&
      !life.schemaTexts.has(schemaText) &&
      life.schemaTexts.size >= this.maxSchemasPerWorker
    ) {
      this.retire(life);
    }
  }

  private post(life: WorkerLife, next: QueuedCheck): void {
    life.schemaTexts.add(next.schemaText);
    const id = this.nextId++;
    const timer = setTimeout(() => this.onTimeout(id), this.timeoutMs);
    this.running = { check: next, id, life, timer };
    const request: JsonSchemaCheckRequest = { id, task: next.task };
    try {
      life.worker.postMessage(request);
    } catch (error) {
      // Structured clone refuses what it cannot copy (a function); that value fails the check.
      clearTimeout(timer);
      this.running = null;
      next.settle(refused({ path: "$", message: `The check failed: ${getErrorMessage(error)}` }));
      this.runNext();
    }
  }

  private start(): WorkerLife | null {
    let worker: Worker;
    try {
      worker = this.startWorker();
    } catch (error) {
      this.failStart(getErrorMessage(error));
      return null;
    }
    const life: WorkerLife = {
      worker,
      ready: false,
      schemaTexts: new Set(),
      startTimer: setTimeout(() => this.onStartTimeout(life), this.startTimeoutMs),
    };
    worker.on("message", (message: JsonSchemaCheckWorkerMessage) => this.onMessage(life, message));
    worker.on("error", (error: unknown) => {
      const reason = getErrorMessage(error);
      if (life.ready) log.warn("[JsonSchemaCheck] Worker failed", { error: reason });
      this.onWorkerGone(life, reason);
    });
    worker.on("exit", (code: number) =>
      this.onWorkerGone(life, `it exited with code ${code} before it was ready`)
    );
    // A worker that stays idle never keeps the process running; a check's own timer and the
    // start timer do. After the listeners: under Node, a `message` listener refs the worker's
    // port again.
    worker.unref();
    this.life = life;
    return life;
  }

  private onMessage(life: WorkerLife, message: JsonSchemaCheckWorkerMessage): void {
    if (this.life !== life) return;
    if ("ready" in message) {
      life.ready = true;
      clearTimeout(life.startTimer);
      this.runNext();
      return;
    }
    const running = this.running;
    if (running?.id !== message.id) return;
    clearTimeout(running.timer);
    this.running = null;
    running.check.settle(message.outcome);
    this.runNext();
  }

  private onTimeout(id: number): void {
    const running = this.running;
    if (running?.id !== id) return;
    this.running = null;
    this.retire(running.life);
    running.check.settle(refused(checkTimedOutError(running.check.task.kind, this.timeoutMs)));
    this.runNext();
  }

  private onStartTimeout(life: WorkerLife): void {
    if (this.life !== life || life.ready) return;
    this.retire(life);
    this.failStart(`it did not say it was ready within ${this.startTimeoutMs} ms`);
  }

  /**
   * `reason` says why a worker that never said it was ready went. A worker that has ended is not
   * terminated again: under Bun 1.3.5 that crashed the process after a failed load.
   */
  private onWorkerGone(life: WorkerLife, reason: string): void {
    if (this.life !== life) return;
    this.life = null;
    clearTimeout(life.startTimer);
    if (!life.ready) {
      this.failStart(reason);
      return;
    }
    const running = this.running;
    if (running?.life === life) {
      clearTimeout(running.timer);
      this.running = null;
      running.check.settle(refused(checkStoppedError(running.check.task.kind)));
    }
    this.runNext();
  }

  /**
   * Stops a worker without waiting for it: terminate() interrupts a running check at its next
   * return to JavaScript, and nothing on the host waits for that.
   */
  private retire(life: WorkerLife): void {
    if (this.life === life) this.life = null;
    clearTimeout(life.startTimer);
    life.worker.terminate().catch((error: unknown) => {
      log.debug("[JsonSchemaCheck] Worker terminate failed", { error: getErrorMessage(error) });
    });
  }

  /**
   * Fails every waiting check, rather than restart at once: a start that failed (a missing
   * script, a load error) would fail again, and the next check tries again.
   */
  private failStart(reason: string): void {
    log.error("[JsonSchemaCheck] The schema-check worker could not start, so schema checks fail", {
      reason,
    });
    this.failQueued((kind) => ({
      validation: {
        success: false,
        unchecked: true,
        errors: [checkUnavailableError(kind, reason)],
      },
    }));
  }

  private failQueued(outcome: (kind: JsonSchemaCheckKind) => JsonSchemaCheckOutcome): void {
    for (const queued of this.queue.splice(0)) {
      queued.settle(outcome(queued.task.kind));
    }
  }
}

let processChecker: BoundedJsonSchemaChecker | undefined;

/** The process's checker, started on its first check. */
export function jsonSchemaChecker(): BoundedJsonSchemaChecker {
  processChecker ??= new BoundedJsonSchemaChecker();
  return processChecker;
}
