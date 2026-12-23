/**
 * The Node layer of SessionFiles: node:fs itself.
 *
 * Each member reads its binding when it is called, not when this module loads. Tests across the
 * repo spy on the node:fs/promises and node:fs namespaces (and on the CommonJS fs object that
 * writeFileAtomic uses), and Bun applies such a spy by replacing the namespace binding. A member
 * that captured the function at load time would bypass the spy.
 */
import { Layer } from "effect";
import * as nodeFs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as nodeFsPromises from "node:fs/promises";
import { SessionFilesTag } from "@/node/services/di/tags";
import { ensurePrivateDir, realpathKeepingBackslash } from "@/node/utils/fs";
import writeFileAtomic, { fsyncParentDirectory } from "@/node/utils/writeFileAtomic";
import type { SessionFiles } from "./sessionFiles";

/**
 * Experiment relaxedSessionDurability: session files skip every fsync (sync and async, files and
 * directories) and leave flushing to the OS. User rationale: on a slow-fsync file system (ZFS
 * measured ~30ms idle, hundreds of ms under load) the history append's fsyncSync freezes the whole
 * backend once per send. Skipping the barrier adds no await, so the Stop ordering the synchronous
 * append guarantees is unchanged; a crash or power loss may lose the last writes instead.
 * Process-wide like node:fs itself; the service container keeps it in step with the experiment.
 */
let relaxedDurability = false;

export function setRelaxedSessionFileDurability(relaxed: boolean): void {
  relaxedDurability = relaxed;
}

const skipFsyncSync: typeof nodeFs.fsyncSync = () => undefined;
const skipHandleSync = (): Promise<void> => Promise.resolve();

/** The handle with sync and datasync as no-ops; every other member is the handle's own. */
function withoutSync(handle: FileHandle): FileHandle {
  return new Proxy(handle, {
    get(target, property) {
      if (property === "sync" || property === "datasync") return skipHandleSync;
      const value: unknown = Reflect.get(target, property, target);
      // Bound to the real handle: FileHandle reads its internal state through `this`.
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

const openWithoutSync: typeof nodeFsPromises.open = async (...args) =>
  withoutSync(await nodeFsPromises.open(...args));

// Inherits every other member, so a lookup reads the current namespace binding and spies on the
// namespace still apply. A Proxy would not do: bun's spyOn on a Proxy never reaches the target.
// Defined, not assigned: the inherited namespace member is read-only.
const relaxedPromises = Object.create(nodeFsPromises, {
  open: { value: openWithoutSync, enumerable: true },
}) as typeof nodeFsPromises;

export const nodeSessionFiles: SessionFiles = {
  // Durable: the namespace itself, so `spyOn(files.promises, ...)` in tests patches it.
  get promises() {
    return relaxedDurability ? relaxedPromises : nodeFsPromises;
  },
  constants: nodeFs.constants,
  get fsyncSync() {
    return relaxedDurability ? skipFsyncSync : nodeFs.fsyncSync;
  },
  get renameSync() {
    return nodeFs.renameSync;
  },
  get rmdirSync() {
    return nodeFs.rmdirSync;
  },
  get rmSync() {
    return nodeFs.rmSync;
  },
  get unlinkSync() {
    return nodeFs.unlinkSync;
  },
  get writeSync() {
    return nodeFs.writeSync;
  },
  writeFileAtomic: (path, data, options) =>
    writeFileAtomic(path, data, relaxedDurability ? { ...options, fsync: false } : options),
  fsyncParentDirectory: (target) =>
    relaxedDurability ? Promise.resolve() : fsyncParentDirectory(target),
  ensurePrivateDir: (dirPath) => ensurePrivateDir(dirPath),
  realpathKeepingBackslash: (target) => realpathKeepingBackslash(target),
};

/** The app's SessionFiles (StoresLive provides it). */
export const SessionFilesNode = Layer.succeed(SessionFilesTag)(nodeSessionFiles);
