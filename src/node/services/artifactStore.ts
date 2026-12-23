import { isUtf8 } from "buffer";
import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import { constants as fsConstants, type Dirent, type Stats } from "fs";
import * as path from "path";
import { assert } from "@/common/utils/assert";
import type {
  ArtifactEntry,
  ArtifactReadOutcome,
  ArtifactReadResult,
} from "@/common/orpc/schemas/artifacts";
import {
  getArtifactKind,
  isBinaryArtifactKind,
  type ArtifactKind,
} from "@/common/utils/artifactKind";
import { realpathKeepingBackslash } from "@/node/utils/fs";

/**
 * Host-filesystem access to a workspace's artifacts dir ($XUM_SCRATCH_DIR/artifacts).
 *
 * The dir is agent-writable, so everything here treats its contents as untrusted:
 * the dir itself must not be a symlink, reads are confined to it by real path, only
 * regular files are opened (a FIFO with no writer would block open() and pin a libuv
 * threadpool thread), and reads stop at a byte cap while reading (a stat-then-read
 * check races growing files).
 *
 * O_NOFOLLOW only covers the last component, so a parent folder swapped for a symlink
 * between realpath and open would still be followed: after open, the descriptor's real
 * path is checked against the dir (verifyOpenedInsideDir).
 *
 * A devcontainer writes its same-path scratch mount from inside the container while this host
 * reads it, so there the writer is across a trust boundary and pathname checks are not enough
 * (a swap can be undone before each re-check). Callers pass `requireDescriptorPaths` for such
 * dirs: listings then reach every folder through held descriptors and reads must verify the
 * opened descriptor, failing closed where that is impossible. Callers route these dirs through
 * the container instead on hosts without descriptor paths (artifactsOperations).
 */

/** Read granularity; small files never allocate the full cap. */
const READ_CHUNK_BYTES = 64 * 1024;

export const ARTIFACTS_DIR_NAME = "artifacts";
/** Bounds one listing IPC payload; the tab is a picker, not a file browser. */
export const MAX_ARTIFACT_LIST_ENTRIES = 500;
/** Nested folders are allowed, but a deep tree is almost certainly not meant as artifacts. */
export const MAX_ARTIFACT_LIST_DEPTH = 4;
/**
 * Directory entries (files, folders and skipped names) one listing may visit. The entry cap
 * alone does not bound the walk: thousands of empty folders would still all be read.
 */
export const MAX_ARTIFACT_LIST_VISITS = 5_000;

const PROC_SELF_FD = "/proc/self/fd";

export interface ArtifactDirAccessOptions {
  /** The dir is written from across a trust boundary (devcontainer mount): never fall back to pathname checks. */
  requireDescriptorPaths?: boolean;
}

/**
 * True when `/proc/self/fd/<fd>` names an open descriptor (Linux), so a path through it resolves
 * from the opened folder instead of re-resolving its (writable) parents. A routing hint only:
 * pinned operations still fail closed if the descriptor path does not work.
 */
export async function hostSupportsDescriptorPaths(): Promise<boolean> {
  try {
    return (await fs.stat(PROC_SELF_FD)).isDirectory();
  } catch {
    return false;
  }
}

function descriptorPath(handle: fs.FileHandle): string {
  return `${PROC_SELF_FD}/${handle.fd}`;
}

export function getArtifactsDir(scratchDir: string): string {
  assert(path.isAbsolute(scratchDir), "scratchDir must be absolute");
  return path.join(scratchDir, ARTIFACTS_DIR_NAME);
}

/** `dir` plus one separator: a pinned file's folder can be the filesystem root (`/`). */
function dirPrefix(dir: string): string {
  return dir.endsWith(path.sep) ? dir : dir + path.sep;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A nested folder or file the walk may not read: skipped, so one bad subtree keeps the rest. */
function isUnreadable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM" || code === "ELOOP";
}

/** Hidden entries (dotfiles, .git, editor swap files) are never artifacts. */
function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

/**
 * True when the artifacts dir exists as a real directory. A symlinked root (for example
 * `artifacts -> ~`) would let the tab browse anything the link points at, so it is refused.
 */
async function isUsableArtifactsRoot(artifactsDir: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(artifactsDir);
    return stat.isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Real path of the artifacts dir, or null when it is missing or not a real directory.
 *
 * A devcontainer writes the same-path scratch mount from inside the container while this host
 * reads it, so `artifacts` can be swapped for a symlink between the lstat check and realpath,
 * and every later containment check would then compare against the link's target. The scratch
 * dir itself is the mount point, which the container cannot replace: the dir's real path must
 * be its parent's real path plus its own name.
 */
async function resolvePinnedArtifactsRoot(artifactsDir: string): Promise<string | null> {
  if (!(await isUsableArtifactsRoot(artifactsDir))) return null;
  const realDir = await realpathKeepingBackslash(artifactsDir);
  const realParent = await realpathKeepingBackslash(path.dirname(artifactsDir));
  return realDir === path.join(realParent, path.basename(artifactsDir)) ? realDir : null;
}

export async function listArtifactsInDir(
  artifactsDir: string,
  options?: ArtifactDirAccessOptions
): Promise<{ entries: ArtifactEntry[]; truncated: boolean }> {
  const entries: ArtifactEntry[] = [];
  let truncated = false;
  let visits = 0;
  // Pinned walk: each folder is opened once (O_NOFOLLOW, so a folder swapped for a symlink is
  // refused) and held while its entries are read, stat'ed and its subfolders opened, all through
  // its descriptor path. A folder swapped after the check therefore cannot redirect the walk.
  const pinned = await hostSupportsDescriptorPaths();
  if (!pinned && options?.requireDescriptorPaths === true) {
    throw new Error("Cannot list a container-written artifacts folder without descriptor paths");
  }
  if (!(await isUsableArtifactsRoot(artifactsDir))) return { entries, truncated };

  // Reads at most the rest of the visit budget from one folder. opendir streams entries, so a
  // huge folder is never materialized whole (readdir would load every entry before the cap).
  const readBounded = async (absDir: string): Promise<Dirent[]> => {
    const dirents: Dirent[] = [];
    // for await closes the handle on completion, break and throw.
    for await (const dirent of await fs.opendir(absDir)) {
      if (visits >= MAX_ARTIFACT_LIST_VISITS) {
        truncated = true;
        break;
      }
      visits += 1;
      dirents.push(dirent);
    }
    return dirents;
  };

  // Once the visit budget is spent, every further readBounded returns nothing, ending the walk.
  const walk = async (dirPath: string, relDir: string, depth: number): Promise<void> => {
    let handle: fs.FileHandle | undefined;
    try {
      let dirents;
      try {
        if (pinned) {
          handle = await fs.open(
            dirPath,
            fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
          );
        }
        dirents = await readBounded(handle ? descriptorPath(handle) : dirPath);
      } catch (error) {
        if (isMissing(error)) return;
        // The root swapped for a symlink after the lstat check: refused like a symlinked root.
        if (depth === 0 && (error as NodeJS.ErrnoException).code === "ELOOP") return;
        // The root's errors surface to the caller; an unreadable subfolder is skipped.
        if (depth > 0 && isUnreadable(error)) {
          truncated = true;
          return;
        }
        throw error;
      }
      await walkEntries(handle ? descriptorPath(handle) : dirPath, dirents, relDir, depth);
    } finally {
      await handle?.close();
    }
  };

  const walkEntries = async (
    dirPath: string,
    dirents: Dirent[],
    relDir: string,
    depth: number
  ): Promise<void> => {
    // Sorted so nested folders are walked in a deterministic order.
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (isHiddenName(dirent.name)) continue;
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      // Names reads would refuse (a backslash, a drive prefix) are not listed either.
      if (typeof parseArtifactRelativePath(relPath) === "string") continue;
      const absPath = path.join(dirPath, dirent.name);
      // Symlinks are skipped (not followed) so the listing can never reach outside the dir.
      if (dirent.isDirectory()) {
        if (depth >= MAX_ARTIFACT_LIST_DEPTH) {
          truncated = true;
          continue;
        }
        await walk(absPath, relPath, depth + 1);
      } else if (dirent.isFile()) {
        try {
          const stat = await fs.lstat(absPath);
          if (!stat.isFile()) continue;
          entries.push({
            path: relPath,
            kind: getArtifactKind(relPath),
            size: stat.size,
            modifiedMs: stat.mtimeMs,
          });
        } catch (error) {
          // Deleted between readdir and lstat: skip it.
          if (isMissing(error)) continue;
          if (isUnreadable(error)) {
            truncated = true;
            continue;
          }
          throw error;
        }
      }
    }
  };

  await walk(artifactsDir, "", 0);
  // Newest first, then cap: the cap must keep the newest files, not the alphabetically first.
  sortArtifactEntries(entries);
  if (entries.length > MAX_ARTIFACT_LIST_ENTRIES) {
    truncated = true;
    entries.length = MAX_ARTIFACT_LIST_ENTRIES;
  }
  return { entries, truncated };
}

/**
 * Validate a listing-relative path. Returns the POSIX segments, or an error string.
 * Hidden segments are refused too, matching the listing, unless `allowHidden` (pinned workspace
 * files such as `.github/workflows/ci.yml` are picked by the user, not listed from a folder).
 */
export function parseArtifactRelativePath(
  relPath: string,
  options?: { allowHidden?: boolean }
): string[] | string {
  if (relPath.length === 0) return "Artifact path is empty";
  if (relPath.includes("\0") || relPath.includes("\\")) return "Artifact path is invalid";
  if (relPath.startsWith("/") || /^[a-zA-Z]:/.test(relPath)) {
    return "Artifact path must be relative to the artifacts folder";
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      (options?.allowHidden !== true && isHiddenName(segment))
    ) {
      return "Artifact path is invalid";
    }
  }
  return segments;
}

export type { ArtifactReadOutcome };

/**
 * Raw bytes of one artifact, before they are shaped into the wire result. Pinned files and
 * shelf copies need the bytes themselves.
 * `bytes` holds at most maxBytes; a file that grew past the cap while read is `too_large`.
 */
export type ArtifactBytesOutcome =
  | { status: "ok"; bytes: Buffer; modifiedMs: number; download?: { offset: number; size: number } }
  | { status: "too_large"; size: number; modifiedMs: number }
  | { status: "missing" }
  | { status: "invalid"; error: string };

export interface ArtifactWriteOptions {
  /**
   * Write only a missing file: a file that exists, or appears during the write, is never
   * replaced (the agent's own page, for one). The finished temp file is hard-linked to the name,
   * which fails when the name is taken, so the file is never seen or left partly written.
   */
  createOnly?: boolean;
}

export interface ArtifactReadOptions extends ArtifactDirAccessOptions {
  downloadChunk?: number | null;
  /** Allow hidden path segments (pinned workspace files). */
  allowHidden?: boolean;
  /**
   * Runtime reads: the root must be a folder named `artifacts` (default true). Pinned workspace
   * files pass false: their root is the checkout, still pinned to its real path.
   */
  requireArtifactsBasename?: boolean;
  /** Shape the result as this kind instead of the extension's (the `artifact` tool's override). */
  kind?: ArtifactKind;
}

/** Use fixed-size ranges so both positional host reads and POSIX dd can seek directly. */
export function downloadRange(chunk: number, maxBytes: number) {
  const length = Math.min(maxBytes, 4 * 1024 * 1024);
  const offset = chunk * length;
  assert(
    Number.isSafeInteger(chunk) && chunk >= 0 && Number.isSafeInteger(offset),
    "invalid download chunk"
  );
  return { offset, length };
}

const DOWNLOAD_CHANGED = "The file changed during download. Reopen it and try again.";

export function downloadBytes(
  bytes: Buffer,
  size: number,
  modifiedMs: number,
  offset: number,
  length: number
): ArtifactBytesOutcome {
  if (
    offset > size ||
    (offset === size && size !== 0) ||
    bytes.length !== Math.min(length, size - offset)
  ) {
    return {
      status: "invalid",
      error: DOWNLOAD_CHANGED,
    };
  }
  return { status: "ok", bytes, modifiedMs, download: { offset, size } };
}

/** Shape a bytes outcome into the read route's result (shared by host and runtime reads). */
export function toArtifactReadOutcome(
  relPath: string,
  outcome: ArtifactBytesOutcome,
  maxBytes: number,
  kind?: ArtifactKind
): ArtifactReadOutcome {
  switch (outcome.status) {
    case "invalid":
      return { success: false, error: outcome.error };
    case "missing":
      return { success: false, error: `Artifact not found: ${relPath}`, missing: true };
    case "too_large":
      return {
        success: true,
        data: tooLargeArtifactResult(relPath, outcome.size, outcome.modifiedMs, maxBytes, kind),
      };
    case "ok":
      return {
        success: true,
        data: buildArtifactReadResult(
          relPath,
          outcome.bytes,
          outcome.modifiedMs,
          maxBytes,
          kind,
          outcome.download
        ),
      };
  }
}

export async function readArtifactFromDir(
  artifactsDir: string,
  relPath: string,
  maxBytes: number,
  options?: ArtifactReadOptions
): Promise<ArtifactReadOutcome> {
  return toArtifactReadOutcome(
    relPath,
    await readArtifactBytesFromDir(artifactsDir, relPath, maxBytes, options),
    maxBytes,
    options?.kind
  );
}

export async function readArtifactBytesFromDir(
  artifactsDir: string,
  relPath: string,
  maxBytes: number,
  options?: ArtifactReadOptions
): Promise<ArtifactBytesOutcome> {
  assert(Number.isInteger(maxBytes) && maxBytes > 0, "maxBytes must be a positive integer");
  const segments = parseArtifactRelativePath(relPath, options);
  if (typeof segments === "string") return { status: "invalid", error: segments };

  const notFound = { status: "missing" as const };
  let realDir: string;
  let realTarget: string;
  let candidate: string;
  try {
    const pinnedDir = await resolvePinnedArtifactsRoot(artifactsDir);
    if (pinnedDir === null) return notFound;
    realDir = pinnedDir;
    candidate = path.join(realDir, ...segments);
    // Only regular files: refuses symlinked leaves (the listing never shows one), FIFOs,
    // sockets, devices and directories before anything is opened.
    if (!(await fs.lstat(candidate)).isFile()) return notFound;
    realTarget = await realpathKeepingBackslash(candidate);
  } catch (error) {
    if (isMissing(error)) return notFound;
    throw error;
  }
  // Symlinked parent folders could still point elsewhere: confine by real path.
  if (!realTarget.startsWith(dirPrefix(realDir))) return notFound;

  let handle: fs.FileHandle;
  try {
    // O_NOFOLLOW closes the leaf's swap-to-symlink window between realpath and open; O_NONBLOCK
    // keeps a leaf swapped for a FIFO after the lstat check from blocking open().
    handle = await fs.open(
      realTarget,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (isMissing(error) || code === "ELOOP") return notFound;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return notFound;
    const requireDescriptorPath = options?.requireDescriptorPaths === true;
    if (
      !(await verifyOpenedInsideDir(
        handle,
        stat,
        realDir,
        candidate,
        realTarget,
        requireDescriptorPath
      ))
    ) {
      return notFound;
    }
    return await readOpenedArtifact(handle, stat, maxBytes, options?.downloadChunk);
  } finally {
    await handle.close();
  }
}

async function readOpenedArtifact(
  handle: fs.FileHandle,
  stat: Stats,
  maxBytes: number,
  chunk?: number | null
): Promise<ArtifactBytesOutcome> {
  if (chunk != null) {
    const { offset, length } = downloadRange(chunk, maxBytes);
    const bytes = await readBytesAt(handle, offset, length);
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      return { status: "invalid", error: DOWNLOAD_CHANGED };
    }
    return downloadBytes(bytes, stat.size, stat.mtimeMs, offset, length);
  }
  if (stat.size > maxBytes) {
    return { status: "too_large", size: stat.size, modifiedMs: stat.mtimeMs };
  }
  // Probe one byte past the preview cap to catch a file that grew after fstat.
  const bytes = await readBytesAt(handle, 0, maxBytes + 1);
  if (bytes.length > maxBytes) {
    return { status: "too_large", size: bytes.length, modifiedMs: stat.mtimeMs };
  }
  return { status: "ok", bytes, modifiedMs: stat.mtimeMs };
}

async function readBytesAt(handle: fs.FileHandle, offset: number, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset + total);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

/**
 * Write a host-maintained file (e.g. the goal status board) into the artifacts dir, with the
 * same containment as reads: the dir must be a real directory (refused when it is a symlink),
 * the path must pass parseArtifactRelativePath, every parent folder must be a real directory
 * under the root's real path, and an existing leaf must be a regular file.
 *
 * Only the artifacts dir and its scratch parent are created, one level each: the folder above
 * them (the workspace session dir) must exist. A refresh that finishes after workspace removal
 * therefore fails instead of recreating the deleted session/scratch dirs.
 *
 * Bytes go to an exclusive hidden temp file next to the target (O_EXCL | O_NOFOLLOW) and are
 * renamed over it, so readers never see a partial file and rename replaces, never follows, a
 * leaf swapped for a symlink after the check. The artifacts dir is agent-writable, so the agent
 * can swap it (or a folder in it) for a symlink between the checks and open(); O_NOFOLLOW only
 * guards the leaf. The opened temp file is therefore verified to be inside the pinned real dir
 * before any byte is written, and the rename result is verified through the still-open
 * descriptor. Throws on any refusal. `createOnly` (see ArtifactWriteOptions) skips an existing
 * file and hard-links the temp file to the target instead of renaming it. link() never replaces
 * or follows the target name, so a folder swap could at worst add a file, never overwrite one.
 */
export async function writeArtifactToDir(
  artifactsDir: string,
  relPath: string,
  content: string,
  options?: ArtifactWriteOptions & { requireDescriptorPaths?: boolean }
): Promise<void> {
  // A container-written dir refuses the swap-raceable inode fallback, as reads do.
  const requireDescriptorPath = options?.requireDescriptorPaths === true;
  const segments = parseArtifactRelativePath(relPath);
  if (typeof segments === "string") throw new Error(segments);
  for (const dir of [path.dirname(artifactsDir), artifactsDir]) {
    try {
      await fs.mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
    }
  }
  if (!(await fs.lstat(artifactsDir)).isDirectory()) {
    throw new Error("Artifacts folder is not a directory");
  }
  const realDir = await realpathKeepingBackslash(artifactsDir);
  // Pin the root: a swap between the lstat above and realpath would make realDir the symlink's
  // target, and every later check would then trust it. The scratch dir above is the mount point
  // in devcontainer mode, which the container cannot replace.
  const pinnedDir = path.join(
    await realpathKeepingBackslash(path.dirname(artifactsDir)),
    path.basename(artifactsDir)
  );
  if (realDir !== pinnedDir) throw new Error("Artifacts folder is not a directory");
  let parent = realDir;
  for (const segment of segments.slice(0, -1)) {
    parent = path.join(parent, segment);
    try {
      await fs.mkdir(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
    }
    if (!(await fs.lstat(parent)).isDirectory()) {
      throw new Error("Artifact folder is not a directory");
    }
  }
  // Codex PRRT_kwDOPxxmWM6oVPBb: rename() re-resolves both paths, so a folder swapped for a
  // symlink between its source and destination lookups moved the verified temp file over a
  // file in the symlink's target. Where descriptor paths exist (Linux), hold the parent folder
  // and create, check and rename through its descriptor path, which never re-resolves the
  // (container-writable) folders above. Elsewhere the pathname checks below remain: container-
  // written dirs are not written from the host there (see resolveArtifactsLocation).
  let dirHandle: fs.FileHandle | undefined;
  if (await hostSupportsDescriptorPaths()) {
    dirHandle = await fs.open(
      parent,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
    );
  }
  try {
    if (dirHandle && (await fs.readlink(descriptorPath(dirHandle))) !== parent) {
      throw new Error("Artifacts folder changed during the write");
    }
    const base = dirHandle ? descriptorPath(dirHandle) : parent;
    await writeArtifactFileInDir(base, parent, realDir, segments, content, {
      requireDescriptorPath,
      createOnly: options?.createOnly === true,
    });
  } finally {
    await dirHandle?.close();
  }
}

/** writeArtifactToDir's file step: `base` names `parent` (its descriptor path when held). */
async function writeArtifactFileInDir(
  base: string,
  parent: string,
  realDir: string,
  segments: string[],
  content: string,
  options: { requireDescriptorPath: boolean; createOnly: boolean }
): Promise<void> {
  const { requireDescriptorPath, createOnly } = options;
  const leaf = segments[segments.length - 1];
  const target = path.join(base, leaf);
  try {
    if (!(await fs.lstat(target)).isFile()) throw new Error("Artifact path is not a regular file");
    if (createOnly) return;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const tempName = `.${leaf}.${randomUUID()}.tmp`;
  const tempPath = path.join(base, tempName);
  const handle = await fs.open(
    tempPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o644
  );
  let renamed = false;
  try {
    const openedStat = await handle.stat();
    if (
      !(await verifyOpenedInsideDir(
        handle,
        openedStat,
        realDir,
        tempPath,
        path.join(parent, tempName),
        requireDescriptorPath
      ))
    ) {
      throw new Error("Artifacts folder changed during the write");
    }
    await handle.writeFile(content, "utf8");
    if (createOnly) {
      await linkUnlessTaken(tempPath, target);
      return;
    }
    await fs.rename(tempPath, target);
    renamed = true;
    // The descriptor follows the file: it must now be the target inside the pinned dir.
    if (
      !(await verifyOpenedInsideDir(
        handle,
        openedStat,
        realDir,
        target,
        path.join(parent, leaf),
        requireDescriptorPath
      ))
    ) {
      throw new Error("Artifacts folder changed during the write");
    }
  } finally {
    await handle.close();
    // The random temp name is ours wherever a swapped folder put it; removing it is safe.
    if (!renamed) await fs.rm(tempPath, { force: true });
  }
}

/**
 * createOnly's publish step: link() gives the finished file the target name only while that
 * name is free (EEXIST on any entry there, a symlink included, which it never follows), so a
 * page that appeared meanwhile is kept, and a failed write never leaves a partial one behind.
 */
async function linkUnlessTaken(file: string, target: string): Promise<void> {
  try {
    await fs.link(file, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
  }
}

/**
 * Close the parent-folder swap window: O_NOFOLLOW guards only the leaf, so a parent replaced
 * by a symlink after the realpath check is followed by open(). Check what was actually opened.
 *
 * Linux (and anything else with /proc/self/fd): the descriptor's own path must be the
 * checked target. Elsewhere: the target must still resolve to the same real path, and that
 * path's inode must be the opened one. That fallback can be raced by swapping the folder away
 * and back between the checks, so it is only for same-user writers: `requireDescriptorPath`
 * (a container-written dir) refuses the read when the descriptor path is unavailable.
 */
async function verifyOpenedInsideDir(
  handle: fs.FileHandle,
  openedStat: Stats,
  realDir: string,
  candidate: string,
  realTarget: string,
  requireDescriptorPath: boolean
): Promise<boolean> {
  let fdPath: string | undefined;
  try {
    fdPath = await fs.readlink(descriptorPath(handle));
  } catch {
    fdPath = undefined;
  }
  if (fdPath !== undefined) {
    return fdPath === realTarget && fdPath.startsWith(dirPrefix(realDir));
  }
  if (requireDescriptorPath) return false;
  try {
    if ((await realpathKeepingBackslash(candidate)) !== realTarget) return false;
    const current = await fs.stat(realTarget);
    return current.dev === openedStat.dev && current.ino === openedStat.ino;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Result for a file over the read cap; the tab shows its path instead of a preview. */
export function tooLargeArtifactResult(
  relPath: string,
  size: number,
  modifiedMs: number,
  maxBytes: number,
  kind: ArtifactKind = getArtifactKind(relPath)
): ArtifactReadResult {
  return {
    status: "too_large",
    path: relPath,
    kind,
    size,
    modifiedMs,
    maxBytes,
  };
}

/**
 * Shape bytes read under the cap into the wire result, shared by host and runtime reads so
 * both return identical results. `bytes` may hold up to maxBytes + 1 bytes (the overflow
 * probe for files that grew while being read).
 */
export function buildArtifactReadResult(
  relPath: string,
  bytes: Buffer,
  modifiedMs: number,
  maxBytes: number,
  kind: ArtifactKind = getArtifactKind(relPath),
  download?: { offset: number; size: number }
): ArtifactReadResult {
  if (bytes.length > maxBytes) {
    return tooLargeArtifactResult(relPath, bytes.length, modifiedMs, maxBytes, kind);
  }
  const meta = { path: relPath, kind, size: bytes.length, modifiedMs };
  if (download || isBinaryArtifactKind(kind)) {
    return {
      status: "ok",
      ...meta,
      ...(download && { downloadOffset: download.offset, size: download.size }),
      encoding: "base64",
      content: bytes.toString("base64"),
      lossless: true,
    };
  }
  if (bytes.includes(0)) return { status: "binary", ...meta };
  return {
    status: "ok",
    ...meta,
    encoding: "utf8",
    content: bytes.toString("utf8"),
    lossless: isUtf8(bytes),
  };
}

/** Newest first; ties by path, so host and runtime listings order identically. */
export function sortArtifactEntries(entries: ArtifactEntry[]): void {
  entries.sort((a, b) => b.modifiedMs - a.modifiedMs || a.path.localeCompare(b.path));
}
