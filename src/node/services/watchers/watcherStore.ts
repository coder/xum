import { createHash, randomBytes } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { z } from "zod";

import assert from "@/common/utils/assert";
import type { WorkspaceSessionLocator } from "@/node/config";
import { log } from "@/node/services/log";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { isErrnoWithCode } from "@/node/utils/fs";
import writeFileAtomic from "@/node/utils/writeFileAtomic";

const WATCHERS_FILE = "watchers.json";
const WATCHER_SCRIPTS_DIR = "watchers";
export const MAX_WATCHER_SCRIPT_BYTES = 64 * 1024;
/** Each watcher is a process and a source of wakes, so a workspace may save only this many. */
export const MAX_WATCHERS_PER_WORKSPACE = 8;

/** An arm of a new watcher name in a workspace that already saves the most it may. */
export class WatcherLimitError extends Error {
  constructor(readonly names: readonly string[]) {
    super(
      `This workspace already has ${names.length} durable watchers (${names.join(", ")}), the most it may have. Stop one with task_stop first, or arm one of these names again to replace it.`
    );
    this.name = "WatcherLimitError";
  }
}

/** A re-arm refused because the watcher's wakes of the last 24 h are at its wake cap. */
export class WatcherWakeCapError extends Error {
  constructor(name: string, cap: number, rearmAtMs: number) {
    super(
      `Watcher "${name}" has reached its daily wake limit of ${cap} wake${cap === 1 ? "" : "s"}. It can be armed again at ${new Date(rearmAtMs).toISOString()}, when enough of its recent wakes are over 24 hours old. To arm it sooner, use a larger wake_cap_per_day, or 0 for no cap.`
    );
    this.name = "WatcherWakeCapError";
  }
}

const WatcherSpecSchema = z
  .object({
    // Always newWatcherScriptFileName(): a path must never leave the watchers dir.
    scriptFile: z.string().regex(/^[0-9a-f]{16}\.sh$/),
    cwd: z.string().min(1),
    everySecs: z.number().int().positive().optional(),
    timeoutSecs: z.number().positive().optional(),
    monitor: z
      .object({
        filter: z.string().min(1),
        filterExclude: z.boolean(),
        cooldownMs: z.number().int().nonnegative(),
        maxEvents: z.number().int().positive().optional(),
        wakeOnExit: z.boolean(),
      })
      .strict(),
    wake: z
      .object({
        context: z.enum(["reset", "normal", "compact"]),
        note: z.string().optional(),
      })
      .strict(),
    expiresAt: z.string().nullable(),
    /** Null: the watcher has no daily wake cap. */
    wakeCapPerDay: z.number().int().positive().nullable(),
    createdAt: z.string().min(1),
  })
  .strict();

const WatcherRunSchema = z
  .object({
    processId: z.string().min(1),
    outputDir: z.string().min(1),
    generation: z.number().int().nonnegative(),
    startedAt: z.string().min(1),
    /** The run's monitor match count as last seen. */
    matches: z.number().int().nonnegative().default(0),
  })
  .strict();

/** Why a watcher ended (see WatcherReconciler.end). */
const WatcherEndCauseSchema = z.enum([
  "stopped",
  "expired",
  "failed",
  "exited",
  "max_events",
  "script_missing",
  "invalid_filter",
  "unsupported_host",
]);
export type WatcherEndCause = z.infer<typeof WatcherEndCauseSchema>;

const WatcherStatusSchema = z
  .object({
    state: z.enum(["active", "paused"]),
    pausedBy: z.enum(["archive", "wake-cap"]).optional(),
    generation: z.number().int().nonnegative(),
    nextRunAt: z.string().min(1),
    failures: z.number().int().nonnegative(),
    lastExit: z
      .object({ code: z.number().int(), at: z.string().min(1) })
      .strict()
      .optional(),
    lastDigest: z.string().optional(),
    wakeTimes: z.array(z.number()),
    wakes: z.number().int().nonnegative(),
    /** Matches across all runs, for max_events. */
    matches: z.number().int().nonnegative().default(0),
    /** The process of the current run; kept so a crash orphan can be killed after a restart. */
    run: WatcherRunSchema.optional(),
    /** An end that could not prove its run's process ended: a later pass finishes it. */
    ending: z
      .object({ cause: WatcherEndCauseSchema, exitCode: z.number().int().optional() })
      .strict()
      .optional(),
  })
  .strict();

const WatcherRecordSchema = z
  .object({ name: z.string().min(1), spec: WatcherSpecSchema, status: WatcherStatusSchema })
  .strict();

const WatcherWakeSchema = z
  .object({
    id: z.string().min(1),
    watcher: z.string().min(1),
    kind: z.enum(["match", "ended"]),
    run: z.number().int().nonnegative(),
    lines: z.array(z.string()),
    dropped: z.number().int().nonnegative(),
    /** The earliest run whose dropped lines a merged match wake counts, when before `run`. */
    firstRun: z.number().int().nonnegative().optional(),
    /** Why an "ended" wake ended its watcher. */
    cause: z.string().optional(),
    exitCode: z.number().int().optional(),
    /** The deleted script of a "script_missing" end. */
    scriptPath: z.string().optional(),
    filter: z.string(),
    filterExclude: z.boolean().default(false),
    wake: WatcherSpecSchema.shape.wake,
    /** Set once a compaction for this wake started: the wake is then sent without another. */
    contextPrepared: z.literal(true).optional(),
    createdAt: z.string().min(1),
  })
  .strict();

export type WatcherSpec = z.infer<typeof WatcherSpecSchema>;
export type WatcherStatus = z.infer<typeof WatcherStatusSchema>;
export type WatcherRecord = z.infer<typeof WatcherRecordSchema>;
export type WatcherWake = z.infer<typeof WatcherWakeSchema>;
export interface WatchersFile {
  version: 1;
  watchers: WatcherRecord[];
  /** Wakes not yet delivered; they outlive the watcher that owes them. */
  wakes: WatcherWake[];
}
/** What arming sets; the rest of the status is kept from the replaced watcher or starts empty. */
export type ArmedStatusInput = Omit<
  WatcherStatus,
  "generation" | "run" | "ending" | "matches" | "wakeTimes" | "wakes"
>;
/** A watcher as the bash tool arms it; the store adds the script file name and the arm time. */
export interface WatcherArmInput {
  name: string;
  script: string;
  spec: Omit<WatcherSpec, "scriptFile" | "createdAt">;
}

/**
 * The top level only: each record is parsed on its own (see parseWatchersFile). Not strict: a
 * key another Xum version wrote must not make the file unreadable and lose every watcher; it is
 * stripped, so the next write drops it.
 */
const WatchersFileShapeSchema = z.object({
  version: z.literal(1),
  watchers: z.array(z.unknown()),
  wakes: z.array(z.unknown()),
});

/**
 * Parses each record on its own, so one bad record (a hand edit, an older or newer Xum)
 * drops only itself. Undefined means the file is not a watchers file at all.
 */
function parseWatchersFile(raw: string): { file: WatchersFile; dropped: number } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const shape = WatchersFileShapeSchema.safeParse(json);
  if (!shape.success) return undefined;
  const watchers = validItems(shape.data.watchers, WatcherRecordSchema);
  const wakes = validItems(shape.data.wakes, WatcherWakeSchema);
  return {
    file: { version: 1, watchers, wakes },
    dropped:
      shape.data.watchers.length - watchers.length + (shape.data.wakes.length - wakes.length),
  };
}

function validItems<T>(items: unknown[], schema: z.ZodType<T>): T[] {
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The watcher an arm of `name` replaces, once it may: a new name needs a free slot. */
function admittedReplacement(
  file: WatchersFile,
  name: string,
  admit: ((replaced: WatcherRecord) => void) | undefined
): WatcherRecord | undefined {
  const replaced = file.watchers.find((watcher) => watcher.name === name);
  if (replaced == null && file.watchers.length >= MAX_WATCHERS_PER_WORKSPACE) {
    throw new WatcherLimitError(file.watchers.map((watcher) => watcher.name));
  }
  if (replaced != null) admit?.(replaced);
  return replaced;
}

/** The status of a newly armed watcher; it carries over what the watcher it replaces must keep. */
function armedStatus(status: ArmedStatusInput, replaced: WatcherStatus | undefined): WatcherStatus {
  if (replaced == null) return { ...status, matches: 0, generation: 0, wakeTimes: [], wakes: 0 };
  return {
    ...status,
    matches: 0,
    generation: replaced.generation,
    wakeTimes: replaced.wakeTimes,
    wakes: replaced.wakes,
    ...(replaced.run != null ? { run: replaced.run } : {}),
  };
}

/** A short stand-in for a file's content; no file has its own digest. */
function digestOf(raw: string | undefined): string {
  return raw == null ? "none" : createHash("sha256").update(raw).digest("base64");
}

function emptyFile(): WatchersFile {
  return { version: 1, watchers: [], wakes: [] };
}

/** True when `workspaceId` names one dir inside the sessions dir (no traversal). */
export function isSessionDirName(workspaceId: string): boolean {
  return (
    workspaceId.trim().length > 0 &&
    workspaceId !== "." &&
    workspaceId !== ".." &&
    path.basename(workspaceId) === workspaceId
  );
}

/** Random, never derived from the watcher name: that is agent text. */
function newWatcherScriptFileName(): string {
  return `${randomBytes(8).toString("hex")}.sh`;
}

/**
 * Durable watcher records of one workspace in `<sessionsDir>/<workspaceId>/watchers.json`, and
 * one script file per watcher beside it. The bash tool writes the spec; only the
 * WatcherReconciler writes the status. The file lives in the session dir, so removing the
 * workspace deletes it.
 */
export class WatcherStore {
  private readonly locks = new MutexMap<string>();
  private readonly changeListeners = new Set<(workspaceId: string) => void>();
  /** The digest of each file as this process first read it or last wrote or rechecked it. */
  private readonly seen = new Map<string, string>();

  constructor(private readonly config: Pick<WorkspaceSessionLocator, "sessionsDir">) {}

  private dir(workspaceId: string): string {
    assert(
      isSessionDirName(workspaceId),
      "WatcherStore requires a workspaceId that names one session dir"
    );
    return path.join(this.config.sessionsDir, workspaceId);
  }

  private filePath(workspaceId: string): string {
    return path.join(this.dir(workspaceId), WATCHERS_FILE);
  }

  scriptPath(workspaceId: string, spec: Pick<WatcherSpec, "scriptFile">): string {
    return path.join(this.dir(workspaceId), WATCHER_SCRIPTS_DIR, spec.scriptFile);
  }

  /**
   * Self-healing: an invalid record is dropped, and a file that is not a watchers file reads as
   * empty after it is moved aside, so the next write cannot destroy what it held.
   */
  async read(workspaceId: string): Promise<WatchersFile> {
    const parsed = await this.parse(workspaceId);
    if (parsed !== "corrupt") return parsed;
    // Moved aside under the lock: a write since the unlocked read may have replaced the file.
    return this.locks.withLock(workspaceId, () => this.readLocked(workspaceId));
  }

  private async readLocked(workspaceId: string): Promise<WatchersFile> {
    const parsed = await this.parse(workspaceId);
    if (parsed !== "corrupt") return parsed;
    await this.moveAside(workspaceId);
    return emptyFile();
  }

  /** The file's content, undefined when there is no file. */
  private async readRaw(workspaceId: string): Promise<string | undefined> {
    try {
      return await fsPromises.readFile(this.filePath(workspaceId), "utf8");
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  private async parse(workspaceId: string): Promise<WatchersFile | "corrupt"> {
    const raw = await this.readRaw(workspaceId);
    if (!this.seen.has(workspaceId)) this.seen.set(workspaceId, digestOf(raw));
    if (raw == null) return emptyFile();
    const parsed = parseWatchersFile(raw);
    if (parsed == null) return "corrupt";
    if (parsed.dropped > 0) {
      log.warn("[watchers] dropped invalid records", { workspaceId, dropped: parsed.dropped });
    }
    return parsed.file;
  }

  private async moveAside(workspaceId: string): Promise<void> {
    const backup = path.join(this.dir(workspaceId), `watchers.corrupt-${Date.now()}.json`);
    try {
      await fsPromises.rename(this.filePath(workspaceId), backup);
      log.warn("[watchers] moved an unreadable watchers.json aside", { workspaceId, backup });
    } catch (error) {
      // Removed by hand since the read: nothing is left to keep.
      if (!isErrnoWithCode(error, "ENOENT")) throw error;
    }
  }

  /** Calls `listener` with the workspace ID after each write of its file; returns the unsubscribe. */
  onChange(listener: (workspaceId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private async write(workspaceId: string, file: WatchersFile): Promise<void> {
    const raw =
      file.watchers.length === 0 && file.wakes.length === 0
        ? undefined
        : `${JSON.stringify(file, null, 2)}\n`;
    if (raw == null) await fsPromises.rm(this.filePath(workspaceId), { force: true });
    else await writeFileAtomic(this.filePath(workspaceId), raw);
    this.seen.set(workspaceId, digestOf(raw));
    this.notifyChange(workspaceId);
  }

  /**
   * Tells the change listeners about each file this process read that another Xum process on the
   * root has written since: the owner lease lets only one of them write, so another process's
   * listeners (a watchers subscription) learn of its writes only from the file.
   */
  async recheckExternalWrites(): Promise<void> {
    for (const workspaceId of [...this.seen.keys()]) {
      try {
        const changed = await this.locks.withLock(workspaceId, async () => {
          const digest = digestOf(await this.readRaw(workspaceId));
          if (this.seen.get(workspaceId) === digest) return false;
          this.seen.set(workspaceId, digest);
          return true;
        });
        if (changed) this.notifyChange(workspaceId);
      } catch (error) {
        log.warn("[watchers] failed to recheck a watchers file", { workspaceId, error });
      }
    }
  }

  private notifyChange(workspaceId: string): void {
    // The file is committed: a subscriber's error must not fail the write (and roll back its script).
    for (const listener of this.changeListeners) {
      try {
        listener(workspaceId);
      } catch (error) {
        log.warn("[watchers] a change listener failed", { workspaceId, error });
      }
    }
  }

  /** Read, change and write the file under the workspace lock; returns what `change` returns. */
  async update<T>(workspaceId: string, change: (file: WatchersFile) => T): Promise<T> {
    return this.locks.withLock(workspaceId, async () => {
      const file = await this.readLocked(workspaceId);
      const result = change(file);
      await this.write(workspaceId, file);
      return result;
    });
  }

  /**
   * Saves a watcher under its name. The same name replaces the watcher and keeps its generation
   * (so the old process is still found and killed) and its wakes (so re-arming does not reset
   * the wake cap); it never adds a second one. Each arm writes a new script file, so a replaced
   * watcher keeps its own script until the replacement is saved.
   */
  async upsert(
    workspaceId: string,
    name: string,
    spec: Omit<WatcherSpec, "scriptFile">,
    status: ArmedStatusInput,
    script: string,
    /** Throws to refuse replacing this watcher; runs under the lock, before anything is written. */
    admitReplacement?: (replaced: WatcherRecord) => void
  ): Promise<{ record: WatcherRecord; replaced?: WatcherRecord }> {
    assert(Buffer.byteLength(script, "utf8") <= MAX_WATCHER_SCRIPT_BYTES, "watcher script too big");
    return this.locks.withLock(workspaceId, async () => {
      const file = await this.readLocked(workspaceId);
      const replaced = admittedReplacement(file, name, admitReplacement);
      const record: WatcherRecord = {
        name,
        spec: { ...spec, scriptFile: newWatcherScriptFileName() },
        status: armedStatus(status, replaced?.status),
      };
      const scriptPath = this.scriptPath(workspaceId, record.spec);
      await fsPromises.mkdir(path.dirname(scriptPath), { recursive: true });
      await writeFileAtomic(scriptPath, script);
      file.watchers = [...file.watchers.filter((watcher) => watcher !== replaced), record];
      try {
        await this.write(workspaceId, file);
      } catch (error) {
        await this.removeScript(workspaceId, record.spec);
        throw error;
      }
      if (replaced != null) {
        // The replacement is saved: a script left behind (its old run still holds it) is harmless.
        await this.removeScript(workspaceId, replaced.spec).catch((error: unknown) => {
          log.warn("[watchers] could not remove a replaced script", { workspaceId, error });
        });
      }
      return { record, ...(replaced != null ? { replaced } : {}) };
    });
  }

  async readScript(workspaceId: string, spec: Pick<WatcherSpec, "scriptFile">): Promise<string> {
    return fsPromises.readFile(this.scriptPath(workspaceId, spec), "utf8");
  }

  async removeScript(workspaceId: string, spec: Pick<WatcherSpec, "scriptFile">): Promise<void> {
    await fsPromises.rm(this.scriptPath(workspaceId, spec), { force: true });
  }

  /** Workspace IDs whose session dir holds a watchers.json. */
  async listWorkspaceIds(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fsPromises.readdir(this.config.sessionsDir);
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return [];
      throw error;
    }
    const found: string[] = [];
    for (const entry of entries) {
      try {
        await fsPromises.access(path.join(this.config.sessionsDir, entry, WATCHERS_FILE));
        found.push(entry);
      } catch {
        // No watchers in this workspace.
      }
    }
    return found;
  }
}
