import fs from "fs/promises";
// The namespace as well as the default export: tests stub realpath by spying on the
// node:fs/promises namespace, and Bun applies such a spy by replacing the namespace binding,
// which the default export (the CommonJS fs.promises object) does not see.
import * as fsPromises from "node:fs/promises";
import * as path from "path";
import { chmodSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "fs";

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

/** The symlinks the realpath walk follows before it gives up, as Linux's ELOOP limit does. */
const MAX_REALPATH_SYMLINK_HOPS = 40;

/**
 * fs.realpath of `target`: the path with every symlink resolved, rejecting with fs.realpath's
 * error codes (ENOENT, ENOTDIR, ELOOP, ...) when it names nothing or loops. A relative `target`
 * resolves against the working folder. Every realpath in src/ goes through this function or
 * realpathKeepingBackslashSync (local/no-raw-realpath): LocalBaseRuntime.writeFile writes to the
 * result and the agent sandbox's file gate judges it, so both must resolve the same file, and a
 * containment check must judge the file that a later read or write opens.
 *
 * On POSIX, a path with a backslash is realpath(3) walked by hand, one name at a time with lstat
 * and readlink, because Bun breaks both shortcuts: its fs.realpath there turns a backslash, an
 * ordinary name character, into a slash (Node keeps it), so under Bun (`xum run`,
 * Terminal-Bench) a write to `a\b.txt` overwrote `a/b.txt` when both existed; and its
 * fs.createWriteStream drops a `..` with the name before it, as path.normalize does, where the
 * kernel would resolve a symlinked folder first. So the walk applies each `..` to the part it has
 * already resolved, and returns a path without one. Bun reads the backslash in a link target
 * correctly, so any other path, and every path on Windows, goes to fs.realpath, with its result
 * and its cost.
 */
export async function realpathKeepingBackslash(target: string): Promise<string> {
  if (!needsRealpathWalk(target)) {
    return fsPromises.realpath(target);
  }
  const walk = realpathWalk(target);
  let step = walk.next();
  while (step.done !== true) {
    step = walk.next(await probeName(step.value));
  }
  return step.value;
}

/**
 * The synchronous twin of realpathKeepingBackslash: fs.realpathSync for a path without a
 * backslash, else the same realpath(3) walk. On Node, fs.realpathSync is a JS walk that applies
 * each `..` lexically first and drops a trailing slash, so for a backslash path the twin can
 * differ from it after a symlink (`link\x/..`) or a file (`a\b/` fails with ENOTDIR). Every
 * sync caller passes a path that path.resolve or path.join built, which has neither, so one walk
 * serves both twins.
 */
export function realpathKeepingBackslashSync(target: string): string {
  if (!needsRealpathWalk(target)) {
    return realpathSync(target);
  }
  const walk = realpathWalk(target);
  let step = walk.next();
  while (step.done !== true) {
    step = walk.next(probeNameSync(step.value));
  }
  return step.value;
}

/** Windows separates names with a backslash, so only POSIX walks, and only for a backslash. */
function needsRealpathWalk(target: string): boolean {
  return path.sep === "/" && target.includes("\\");
}

/** What the walk learns from one name: the link it holds, or whether it is a folder. */
type NameProbe = { link: string } | { folder: boolean };

async function probeName(name: string): Promise<NameProbe> {
  const stats = await fs.lstat(name);
  return stats.isSymbolicLink()
    ? { link: await fs.readlink(name) }
    : { folder: stats.isDirectory() };
}

function probeNameSync(name: string): NameProbe {
  const stats = lstatSync(name);
  return stats.isSymbolicLink() ? { link: readlinkSync(name) } : { folder: stats.isDirectory() };
}

/**
 * realpath(3) of `target` as a walk that yields each path to probe (resolved, free of symlinks and
 * `..`, plus one name) and takes back what the probe found, so the async and the sync twin share
 * it. It returns the resolved path, and throws ENOTDIR or ELOOP where realpath(3) fails with them;
 * a probe's own error (ENOENT, EACCES, ...) ends the walk with that error.
 */
function* realpathWalk(target: string): Generator<string, string, NameProbe> {
  // As realpath(3): a relative path continues the working folder, which getcwd returns without
  // links, and no `..` is applied before the names in front of it are resolved.
  const absolute = target.startsWith("/") ? target : `${process.cwd()}/${target}`;
  // The names still to walk, the next one last.
  const pending = absolute.split("/").reverse();
  let resolved = "";
  let hops = 0;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (name === "" || name === ".") {
      continue;
    }
    if (name === "..") {
      resolved = resolved.slice(0, resolved.lastIndexOf("/"));
      continue;
    }
    const next = `${resolved}/${name}`;
    const probe = yield next;
    if ("link" in probe) {
      if (++hops > MAX_REALPATH_SYMLINK_HOPS) {
        throw realpathError("ELOOP", "too many symbolic links encountered", target);
      }
      if (probe.link.startsWith("/")) {
        resolved = "";
      }
      pending.push(...probe.link.split("/").reverse());
    } else if (!probe.folder && pending.length > 0) {
      // Only a folder can have names after it, even "", "." or "..": realpath(3) checks that too.
      throw realpathError("ENOTDIR", "not a directory", target);
    } else {
      resolved = next;
    }
  }
  return resolved === "" ? "/" : resolved;
}

/** The error fs.realpath raises with `code`, so callers that test the code see the same one. */
function realpathError(code: string, description: string, target: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${description}, realpath '${target}'`), {
    code,
    syscall: "realpath",
    path: target,
  });
}
