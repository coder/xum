import { createHash } from "node:crypto";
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

const WatcherSpecSchema = z
  .object({
    // Always watcherScriptFileName(): a path must never leave the watchers dir.
    scriptFile: z.string().regex(/^[0-9a-f]{16}\.sh$/),
    cwd: z.string().min(1),
    sandbox: z.enum(["inside", "outside"]),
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
    wakeCapPerDay: z.number().int().positive(),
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
    /** Why an "ended" wake ended its watcher. */
    cause: z.string().optional(),
    exitCode: z.number().int().optional(),
    /** The deleted script of a "script_missing" end. */
    scriptPath: z.string().optional(),
    filter: z.string(),
    filterExclude: z.boolean().default(false),
    wake: WatcherSpecSchema.shape.wake,
    createdAt: z.string().min(1),
  })
  .strict();

const WatchersFileSchema = z
  .object({
    version: z.literal(1),
    watchers: z.array(WatcherRecordSchema),
    /** Wakes not yet delivered; they outlive the watcher that owes them. */
    wakes: z.array(WatcherWakeSchema),
  })
  .strict();

export type WatcherSpec = z.infer<typeof WatcherSpecSchema>;
export type WatcherStatus = z.infer<typeof WatcherStatusSchema>;
export type WatcherRecord = z.infer<typeof WatcherRecordSchema>;
export type WatcherWake = z.infer<typeof WatcherWakeSchema>;
export type WatchersFile = z.infer<typeof WatchersFileSchema>;
/** What arming sets; the rest of the status is kept from the replaced watcher or starts empty. */
export type ArmedStatusInput = Omit<
  WatcherStatus,
  "generation" | "run" | "matches" | "wakeTimes" | "wakes"
>;

const WatchersFileShapeSchema = z
  .object({ version: z.literal(1), watchers: z.array(z.unknown()), wakes: z.array(z.unknown()) })
  .strict();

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

/** The script file name comes from a hash: the watcher name is agent text. */
export function watcherScriptFileName(name: string): string {
  return `${createHash("sha256").update(name).digest("hex").slice(0, 16)}.sh`;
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
    let raw: string;
    try {
      raw = await fsPromises.readFile(this.filePath(workspaceId), "utf8");
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return emptyFile();
      throw error;
    }
    const parsed = parseWatchersFile(raw);
    if (parsed != null) {
      if (parsed.dropped > 0) {
        log.warn("[watchers] dropped invalid records", { workspaceId, dropped: parsed.dropped });
      }
      return parsed.file;
    }
    await this.moveAside(workspaceId);
    return emptyFile();
  }

  private async moveAside(workspaceId: string): Promise<void> {
    const backup = path.join(this.dir(workspaceId), `watchers.corrupt-${Date.now()}.json`);
    try {
      await fsPromises.rename(this.filePath(workspaceId), backup);
      log.warn("[watchers] moved an unreadable watchers.json aside", { workspaceId, backup });
    } catch (error) {
      // A concurrent read moved it first.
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
    if (file.watchers.length === 0 && file.wakes.length === 0) {
      await fsPromises.rm(this.filePath(workspaceId), { force: true });
    } else {
      await writeFileAtomic(this.filePath(workspaceId), `${JSON.stringify(file, null, 2)}\n`);
    }
    for (const listener of this.changeListeners) listener(workspaceId);
  }

  /** Read, change and write the file under the workspace lock; returns what `change` returns. */
  async update<T>(workspaceId: string, change: (file: WatchersFile) => T): Promise<T> {
    return this.locks.withLock(workspaceId, async () => {
      const file = await this.read(workspaceId);
      const result = change(file);
      await this.write(workspaceId, file);
      return result;
    });
  }

  /**
   * Saves a watcher under its name. The same name replaces the watcher and keeps its generation
   * (so the old process is still found and killed) and its wakes (so re-arming does not reset
   * the wake cap); it never adds a second one.
   */
  async upsert(
    workspaceId: string,
    name: string,
    spec: WatcherSpec,
    status: ArmedStatusInput,
    script: string
  ): Promise<{ record: WatcherRecord; replaced?: WatcherRecord }> {
    assert(Buffer.byteLength(script, "utf8") <= MAX_WATCHER_SCRIPT_BYTES, "watcher script too big");
    return this.locks.withLock(workspaceId, async () => {
      const scriptPath = this.scriptPath(workspaceId, spec);
      await fsPromises.mkdir(path.dirname(scriptPath), { recursive: true });
      await writeFileAtomic(scriptPath, script);
      const file = await this.read(workspaceId);
      const replaced = file.watchers.find((watcher) => watcher.name === name);
      const record: WatcherRecord = { name, spec, status: armedStatus(status, replaced?.status) };
      file.watchers = [...file.watchers.filter((watcher) => watcher !== replaced), record];
      await this.write(workspaceId, file);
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
