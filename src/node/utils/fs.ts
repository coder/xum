import fs from "fs/promises";
import * as path from "path";
import { chmodSync, mkdirSync } from "fs";

/**
 * Ensure a directory exists with owner-only permissions (0o700).
 * Defense-in-depth: the process umask should already enforce this,
 * but explicit mode makes the security intent clear at each callsite.
 * Also tightens permissions on pre-existing directories from older installs.
 */
export async function ensurePrivateDir(
  dirPath: string,
  // Another file system (the in-memory session files) passes its own; the default is read on
  // each call.
  fsp: Pick<typeof fs, "mkdir" | "chmod"> = fs
): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
  // chmod is needed because mkdir does not change permissions on existing dirs
  await fsp.chmod(dirPath, 0o700);
}

export function ensurePrivateDirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  // chmod is needed because mkdir does not change permissions on existing dirs
  chmodSync(dirPath, 0o700);
}

/**
 * Returns true when `error` looks like a Node `NodeJS.ErrnoException`
 * carrying the given POSIX-style error `code` (e.g. "ENOENT", "EEXIST").
 *
 * Centralised because fs / runtime callers across the node layer need this
 * exact narrow-and-compare pattern and previously each open-coded it.
 */
export function isErrnoWithCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

/** True for Node fs-style errors carrying a string errno code (EACCES, EIO, ...). */
export function isErrnoException(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
  );
}

/** The symlinks realpathKeepingBackslash follows before it gives up, as Linux's ELOOP limit does. */
const MAX_REALPATH_SYMLINK_HOPS = 40;

/**
 * fs.realpath of `target` (absolute): the path with every symlink resolved, rejecting when it
 * names nothing or loops. LocalBaseRuntime.writeFile writes to it and the agent sandbox's file
 * gate judges it, so both must resolve the same file.
 *
 * On POSIX this is realpath(3) walked by hand, one name at a time with lstat and readlink, because
 * Bun breaks both shortcuts: its fs.realpath there turns a backslash, an ordinary name character,
 * into a slash (Node keeps it), so under Bun (`xum run`, Terminal-Bench) a write to `a\b.txt`
 * overwrote `a/b.txt` when both existed; and its fs.createWriteStream drops a `..` with the name
 * before it, as path.normalize does, where the kernel would resolve a symlinked folder first. So
 * the walk applies each `..` to the part it has already resolved, and returns a path without one.
 */
export async function realpathKeepingBackslash(target: string): Promise<string> {
  if (path.sep !== "/") {
    return fs.realpath(target);
  }
  // The names still to walk, the next one last.
  const pending = target.split("/").reverse();
  let resolved = "";
  let hops = 0;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const step = await walkName(resolved, name);
    if (typeof step === "string") {
      resolved = step;
      continue;
    }
    if (++hops > MAX_REALPATH_SYMLINK_HOPS) {
      throw new Error(`Too many symlinks: ${target}`);
    }
    if (step.link.startsWith("/")) {
      resolved = "";
    }
    pending.push(...step.link.split("/").reverse());
  }
  return resolved === "" ? "/" : resolved;
}

/**
 * One name of realpathKeepingBackslash's walk from `resolved` (a path free of symlinks and `..`):
 * the path it leads to, or the link it names, whose own names the walk takes next.
 */
async function walkName(resolved: string, name: string): Promise<string | { link: string }> {
  if (name === "" || name === ".") {
    return resolved;
  }
  if (name === "..") {
    return resolved.slice(0, resolved.lastIndexOf("/"));
  }
  const next = `${resolved}/${name}`;
  return (await fs.lstat(next)).isSymbolicLink() ? { link: await fs.readlink(next) } : next;
}
