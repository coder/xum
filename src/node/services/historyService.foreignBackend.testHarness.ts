/**
 * Two backends on one Xum home (the desktop app beside `xum server`, docs/config/server-access.mdx)
 * as two HistoryService instances on one root: each has its own in-process mutex, and they share
 * chat.jsonl, chat-archive.jsonl and the history write lock file. Hooks on one backend's file and
 * lock calls let a test order the two backends' steps with no sleeps.
 */
import * as path from "node:path";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import type { Config } from "@/node/config";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { HistoryService, type HistoryServiceParts } from "./historyService";
import {
  FileHistoryTruncateRecovery,
  type HistoryTruncateRecovery,
} from "./historyTruncateRecovery";
import { nodeSessionFiles } from "./sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "./sessionFiles/sessionFiles";
import { nodeSessionLocks } from "./sessionLocks/nodeSessionLocks";
import { historyWriteLockPath } from "./workspaceRemoval";

export const boundary = (id: string): MuxMessage =>
  createMuxMessage(id, "assistant", "Compacted summary", {
    compacted: "user",
    compactionBoundary: true,
    compactionEpoch: 1,
    muxMetadata: { type: "compaction-summary" },
  });

/** Where one backend's file and lock calls stop, so the test can order two backends' steps. */
export interface Hooks {
  /** Before a stat, open or readFile by path, and before a read on a handle of that path. */
  beforeAccess?: (file: string) => Promise<void> | void;
  /** After a handle opened with `flags` closes. */
  afterClose?: (file: string, flags: unknown) => Promise<void> | void;
  /** Before an rm, a rename away from or an atomic write of this path; a throw fails the call. */
  beforeChange?: (file: string) => Promise<void> | void;
  /** When the backend asks for the history write lock of `workspaceId`; the request waits for it. */
  onWriteLock?: () => Promise<void> | void;
}

/** A point one call stops at until the test lets it go on. */
export function gate() {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    reached,
    release,
    pass: () => {
      arrive();
      return released;
    },
  };
}

/**
 * One backend as its own process has it: its own in-process mutex, the shared files and the
 * shared history write lock file of `workspaceId`, with `hooks` on its file and lock calls.
 */
export function backend(
  config: Config,
  workspaceId: string,
  hooks: Hooks,
  parts: Partial<HistoryServiceParts> = {}
): HistoryService {
  const base = nodeSessionFiles.promises;
  const stat = (async (...args: Parameters<typeof base.stat>) => {
    await hooks.beforeAccess?.(String(args[0]));
    return base.stat(...args);
  }) as typeof base.stat;
  const readFile = (async (...args: Parameters<typeof base.readFile>) => {
    if (typeof args[0] === "string") await hooks.beforeAccess?.(args[0]);
    return base.readFile(...args);
  }) as typeof base.readFile;
  const open: typeof base.open = async (file, flags, mode) => {
    await hooks.beforeAccess?.(String(file));
    const handle = await base.open(file, flags, mode);
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      await hooks.beforeAccess?.(String(file));
      return read(...args);
    }) as typeof handle.read;
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      await hooks.afterClose?.(String(file), flags);
    };
    return handle;
  };
  const rm: typeof base.rm = async (file, options) => {
    await hooks.beforeChange?.(String(file));
    return base.rm(file, options);
  };
  const rename: typeof base.rename = async (from, to) => {
    await hooks.beforeChange?.(String(from));
    return base.rename(from, to);
  };
  const writeFileAtomic: SessionFiles["writeFileAtomic"] = async (file, ...rest) => {
    await hooks.beforeChange?.(String(file));
    return nodeSessionFiles.writeFileAtomic(file, ...rest);
  };
  const files: SessionFiles = {
    ...nodeSessionFiles,
    writeFileAtomic,
    promises: { ...base, stat, readFile, open, rm, rename },
  };
  const lockPath = historyWriteLockPath(config.rootDir, workspaceId);
  return new HistoryService(
    config,
    files,
    {
      ...nodeSessionLocks,
      workspaceFiles: new MutexMap<string>(),
      acquireProcessFileLock: async (options) => {
        if (options.lockPath === lockPath) await hooks.onWriteLock?.();
        return nodeSessionLocks.acquireProcessFileLock(options);
      },
    },
    parts
  );
}

/**
 * The truncate recovery of a backend that is about to crash: it writes the transaction's marker
 * and tombstone as any backend does, but runs no recovery, so they stay on disk for the next
 * backend, as after a process death.
 */
export function crashingTruncateRecovery(config: Config): HistoryTruncateRecovery {
  const format = new FileHistoryTruncateRecovery({
    files: nodeSessionFiles,
    sessionDir: (workspaceId) => path.join(config.sessionsDir, workspaceId),
    receipts: () => ({ invalidate: () => undefined }),
    underWriteLock: () => Promise.reject(new Error("a crashing backend recovers nothing")),
  });
  return {
    artifactPaths: (workspaceId) => format.artifactPaths(workspaceId),
    marker: (archive, chat) => format.marker(archive, chat),
    pending: () => Promise.resolve(false),
    recover: () => Promise.resolve(false),
    recoverBeforeWrite: () => Promise.resolve(false),
    recoverBeforeRead: () => Promise.resolve(),
  };
}
