import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";

export type { WorkspaceStorageInfo };

/** POSIX st_blocks is always counted in 512-byte units, independent of the filesystem block size. */
const ST_BLOCK_BYTES = 512;

/**
 * Walks are capped so a pathological checkout cannot pin the host: past the cap the measurement
 * returns status "unknown" with the partial numbers instead of pretending the set is complete.
 */
const MAX_FILES = 200_000;

const PROBE_COMPILE_TIMEOUT_MS = 30_000;
const PROBE_RUN_TIMEOUT_MS = 120_000;
const MOUNT_TIMEOUT_MS = 5_000;

/**
 * Measures how much disk a checkout occupies and how much of it is clone/hard-link shared.
 *
 * Never throws: every failure path returns an honest WorkspaceStorageInfo status instead.
 * Symlinks are never followed (neither in the walk nor by the probe), so a checkout cannot be
 * measured through a symlink into another tree.
 *
 * On APFS the shared-storage answer comes from getattrlist via scripts/apfs-probe.c: privateSize
 * is the bytes unique to a file, so reclaimable stays conservative - shared extents that would
 * survive deletion (e.g. a node_modules cloned from the main checkout) are never counted as
 * reclaimable, and neither are shared extents of diverged clone families whose closure cannot be
 * proven from the probe's refcounts. On other filesystems only hard-link sharing (st_nlink) is
 * detectable.
 */
export async function measureWorkspaceStorage(
  workspacePath: string,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  try {
    if (signal?.aborted) {
      return { status: "unknown", error: "aborted" };
    }

    const rootStat = await fsp.stat(workspacePath).catch(() => null);
    if (!rootStat) {
      return { status: "missing" };
    }
    if (!rootStat.isDirectory()) {
      return { status: "unknown", error: "checkout path is not a directory" };
    }

    const files: string[] = [];
    const truncated = await walkRegularFiles(workspacePath, files, signal);
    if (signal?.aborted) {
      return { status: "unknown", error: "aborted" };
    }

    const groups = await collectInodeGroups(files);
    const allocatedBytes = [...groups.values()].reduce((sum, g) => sum + g.allocationBytes, 0);
    const apparentBytes = [...groups.values()].reduce((sum, g) => sum + g.apparentBytes, 0);

    if (truncated) {
      return {
        status: "unknown",
        error: `checkout exceeded the ${MAX_FILES}-file measurement cap; numbers are partial`,
        apparentBytes,
        allocatedBytes,
        cloneDetection: "unsupported",
      };
    }

    const fstype = detectFstype(workspacePath);
    if (process.platform !== "darwin" || fstype !== "apfs") {
      return finalizeWithoutProbe(groups, allocatedBytes, apparentBytes);
    }

    const probeResults = await runPrivateSizeProbe(files, signal);
    if (signal?.aborted) {
      return { status: "unknown", error: "aborted" };
    }
    if (!probeResults) {
      return {
        status: "ok",
        apparentBytes,
        allocatedBytes,
        cloneDetection: "unavailable",
      };
    }

    let privateBytes = 0;
    let sharedGroups = 0;
    for (const group of groups.values()) {
      const probe = group.probePath != null ? probeResults.get(group.probePath) : undefined;
      const privateSize = probe?.privateSize;
      if (privateSize == null) {
        // Probe failed for this inode: its sharing is unknown, so its allocation counts as
        // shared rather than risking an overcounted reclaimable estimate.
        group.privateBytes = 0;
        sharedGroups += 1;
        continue;
      }
      group.privateBytes = Math.min(privateSize, group.allocationBytes);
      if (group.privateBytes < group.allocationBytes) {
        sharedGroups += 1;
      }
    }
    privateBytes = [...groups.values()].reduce((sum, g) => sum + g.privateBytes, 0);

    return {
      status: "ok",
      apparentBytes,
      allocatedBytes,
      privateBytes,
      sharedBytes: allocatedBytes - privateBytes,
      reclaimableEstimateBytes: privateBytes,
      sharedFileCount: sharedGroups,
      cloneDetection: "apfs",
    };
  } catch (error) {
    return {
      status: "unknown",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface FileProbeResult {
  privateSize?: number;
  error?: string;
}

interface InodeGroup {
  allocationBytes: number;
  apparentBytes: number;
  /** Directory entries seen for this inode; st_nlink is the true link count. */
  entryCount: number;
  nlink: number;
  /** Representative path probed with getattrlist (all entries of an inode share the answer). */
  probePath: string | null;
  privateBytes: number;
}

async function walkRegularFiles(
  root: string,
  files: string[],
  signal?: AbortSignal
): Promise<boolean> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (signal?.aborted) {
      return true;
    }
    const dir = stack.pop();
    if (dir === undefined) {
      break;
    }
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      // Unreadable directory: skipped, not fatal. The measured set stays self-consistent.
      continue;
    }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!dirent.isFile()) {
        continue;
      }
      if (files.length >= MAX_FILES) {
        return true;
      }
      files.push(fullPath);
    }
  }
  return false;
}

async function collectInodeGroups(files: string[]): Promise<Map<string, InodeGroup>> {
  const groups = new Map<string, InodeGroup>();
  for (const filePath of files) {
    let stat;
    try {
      stat = await fsp.lstat(filePath, { bigint: false, throwIfNoEntry: false });
    } catch {
      stat = undefined;
    }
    if (!stat?.isFile()) {
      // Vanished mid-walk or replaced by a symlink: excluded rather than measured wrong.
      continue;
    }
    const key = `${stat.dev}:${stat.ino}`;
    const existing = groups.get(key);
    if (existing) {
      existing.entryCount += 1;
      existing.apparentBytes += stat.size;
      continue;
    }
    groups.set(key, {
      allocationBytes: stat.blocks * ST_BLOCK_BYTES,
      apparentBytes: stat.size,
      entryCount: 1,
      nlink: stat.nlink,
      probePath: stat.size > 0 ? filePath : null,
      privateBytes: 0,
    });
  }
  return groups;
}

/**
 * Non-APFS fallback: only hard-link sharing is detectable. An inode whose every directory entry
 * was seen inside the measured set dies completely with the set; anything else is shared.
 */
function finalizeWithoutProbe(
  groups: Map<string, InodeGroup>,
  allocatedBytes: number,
  apparentBytes: number
): WorkspaceStorageInfo {
  let privateBytes = 0;
  let sharedGroups = 0;
  for (const group of groups.values()) {
    if (group.entryCount < group.nlink) {
      sharedGroups += 1;
      continue;
    }
    group.privateBytes = group.allocationBytes;
    privateBytes += group.allocationBytes;
  }
  return {
    status: "ok",
    apparentBytes,
    allocatedBytes,
    privateBytes,
    sharedBytes: allocatedBytes - privateBytes,
    reclaimableEstimateBytes: privateBytes,
    sharedFileCount: sharedGroups,
    cloneDetection: "unsupported",
  };
}

/**
 * Parses `mount` output (fstype is not exposed by statfsSync on macOS) and returns the fstype of
 * the filesystem mounted at the longest mount point that contains targetPath, or null when the
 * answer cannot be determined. Mount points escape spaces as \\040.
 */
function detectFstype(targetPath: string): string | null {
  let output: string;
  try {
    const result = spawnSync("mount", [], {
      encoding: "utf8",
      timeout: MOUNT_TIMEOUT_MS,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") {
      return null;
    }
    output = result.stdout;
  } catch {
    return null;
  }

  const resolved = path.resolve(targetPath);
  let best: { mountPoint: string; fstype: string } | null = null;
  for (const line of output.split("\n")) {
    const onIndex = line.indexOf(" on ");
    const parenIndex = line.lastIndexOf(" (");
    if (onIndex <= 0 || parenIndex < onIndex) {
      continue;
    }
    const mountPoint = decodeMountEscapes(line.slice(onIndex + 4, parenIndex));
    const fstype = line.slice(parenIndex + 2, line.indexOf(",", parenIndex) || line.length - 1);
    const within =
      mountPoint === resolved ||
      resolved.startsWith(mountPoint.endsWith("/") ? mountPoint : mountPoint + "/");
    if (!within) {
      continue;
    }
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = { mountPoint, fstype };
    }
  }
  return best?.fstype ?? null;
}

function decodeMountEscapes(text: string): string {
  return text.replaceAll("\\040", " ").replaceAll("\\134", "\\").replaceAll("\\011", "\t");
}

let probeBinaryPath: string | null | undefined;

async function getProbeBinary(): Promise<string | null> {
  if (probeBinaryPath !== undefined) {
    return probeBinaryPath;
  }
  try {
    // __dirname (not import.meta.dir): tsconfig.main.json's module target rejects import.meta,
    // and bun provides __dirname in both CJS and ESM transpilation.
    const sourcePath = path.resolve(__dirname, "../../../scripts/apfs-probe.c");
    const source = await fsp.readFile(sourcePath, "utf8");
    const hash = crypto.createHash("sha256").update(source).digest("hex").slice(0, 24);
    const binaryPath = path.join(os.tmpdir(), `xum-apfs-probe-${hash}`);
    const binaryReady = await fsp
      .access(binaryPath)
      .then(() => true)
      .catch(() => false);
    if (!binaryReady) {
      const compile = spawnSync("/usr/bin/cc", ["-O2", "-o", binaryPath, sourcePath], {
        timeout: PROBE_COMPILE_TIMEOUT_MS,
      });
      const compiled = await fsp
        .access(binaryPath)
        .then(() => true)
        .catch(() => false);
      if (compile.status !== 0 || !compiled) {
        probeBinaryPath = null;
        return probeBinaryPath;
      }
    }
    probeBinaryPath = binaryPath;
    return probeBinaryPath;
  } catch {
    probeBinaryPath = null;
    return probeBinaryPath;
  }
}

/**
 * Runs the compiled probe once for the whole file set (length-prefixed paths on stdin, one JSON
 * line per file on stdout). Returns null when the probe is unavailable or the batch fails.
 */
async function runPrivateSizeProbe(
  files: string[],
  signal?: AbortSignal
): Promise<Map<string, FileProbeResult> | null> {
  const binaryPath = await getProbeBinary();
  if (!binaryPath) {
    return null;
  }

  return new Promise((resolve) => {
    const results = new Map<string, FileProbeResult>();
    let stdoutBuffer = "";
    let settled = false;

    const child = spawn(binaryPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, PROBE_RUN_TIMEOUT_MS);

    const finish = (failure: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (failure !== null) {
        resolve(null);
        return;
      }
      resolve(results);
    };

    const onAbort = () => {
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as {
              path?: string;
              privateSize?: number;
              error?: string;
            };
            if (typeof parsed.path === "string") {
              if (typeof parsed.error === "string") {
                results.set(parsed.path, { error: parsed.error });
              } else if (typeof parsed.privateSize === "number") {
                results.set(parsed.path, { privateSize: parsed.privateSize });
              }
            }
          } catch {
            // A malformed line only loses that one file's sharing answer.
          }
        }
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });
    child.on("error", () => {
      signal?.removeEventListener("abort", onAbort);
      finish("probe process failed to start");
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        finish("aborted");
        return;
      }
      finish(code === 0 ? null : `probe exited with code ${code ?? "signal"}`);
    });

    let stdinClosed = false;
    const writeChunk = () => {
      while (files.length > 0) {
        const filePath = files[0];
        if (filePath === undefined) {
          break;
        }
        const packet = `${Buffer.byteLength(filePath)}\n${filePath}\n`;
        const written = child.stdin.write(packet);
        files.shift();
        if (!written) {
          child.stdin.once("drain", writeChunk);
          return;
        }
      }
      stdinClosed = true;
      child.stdin.end();
    };
    child.stdin.on("error", () => {
      // EPIPE after the probe exits early: the close handler settles the result.
      if (!stdinClosed) {
        finish("probe closed stdin early");
      }
    });
    writeChunk();
  });
}
