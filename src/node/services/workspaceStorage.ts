import { execFile, spawn } from "node:child_process";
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
  const key = path.resolve(workspacePath);
  const inFlight = measurementsInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }
  const promise = measureWithBackpressure(workspacePath, signal);
  measurementsInFlight.set(key, promise);
  void promise.finally(() => {
    const current = measurementsInFlight.get(key);
    if (current === promise) {
      measurementsInFlight.delete(key);
    }
  });
  return promise;
}

/**
 * Concurrent measurements are capped so several archived rows refreshing at once cannot spin up
 * many full-tree walks and probes on the same host.
 */
const MAX_CONCURRENT_MEASUREMENTS = 2;
const measurementsInFlight = new Map<string, Promise<WorkspaceStorageInfo>>();
let activeMeasurements = 0;
const measurementWaiters: Array<() => void> = [];

async function measureWithBackpressure(
  workspacePath: string,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  if (activeMeasurements >= MAX_CONCURRENT_MEASUREMENTS) {
    await new Promise<void>((resolve) => {
      measurementWaiters.push(resolve);
    });
  }
  activeMeasurements += 1;
  try {
    return await measureUncached(workspacePath, signal);
  } finally {
    activeMeasurements -= 1;
    measurementWaiters.shift()?.();
  }
}

async function measureUncached(
  workspacePath: string,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  try {
    const measured = await collectMeasuredSet(workspacePath, signal);
    if ("status" in measured) {
      return measured;
    }
    return await measureCloneSharing(measured, workspacePath, signal);
  } catch (error) {
    return {
      status: "unknown",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface MeasuredSet {
  apparentBytes: number;
  allocatedBytes: number;
  files: string[];
  groups: Map<string, InodeGroup>;
}

/** Stats the root, walks the checkout and groups the files by inode. */
async function collectMeasuredSet(
  workspacePath: string,
  signal?: AbortSignal
): Promise<MeasuredSet | WorkspaceStorageInfo> {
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
  return { apparentBytes, allocatedBytes, files, groups };
}

/** APFS-only tail of the measurement: fstype gate, probe run and private/shared attribution. */
async function measureCloneSharing(
  measured: MeasuredSet,
  workspacePath: string,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  const { apparentBytes, allocatedBytes, files, groups } = measured;

  const fstype = await detectFstype(workspacePath);
  if (process.platform !== "darwin" || fstype !== "apfs") {
    return finalizeWithoutProbe(allocatedBytes, apparentBytes);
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

  const aggregation = aggregateProbeResults(groups, probeResults);
  return {
    status: "ok",
    apparentBytes,
    allocatedBytes,
    privateBytes: aggregation.privateBytes,
    sharedBytes: allocatedBytes - aggregation.privateBytes,
    reclaimableEstimateBytes: aggregation.privateBytes,
    sharedFileCount: aggregation.sharedGroups,
    cloneDetection: "apfs",
    ...(aggregation.probeMisses > 0
      ? {
          error: `the APFS probe missed ${aggregation.probeMisses} files; their storage is counted as shared`,
        }
      : {}),
  };
}

/** Attributes each inode's allocation as private or shared from the probe's answers. */
function aggregateProbeResults(
  groups: Map<string, InodeGroup>,
  probeResults: Map<string, FileProbeResult>
): { privateBytes: number; sharedGroups: number; probeMisses: number } {
  let privateBytes = 0;
  let sharedGroups = 0;
  let probeMisses = 0;
  for (const group of groups.values()) {
    if (group.allocationBytes === 0) {
      // Empty files occupy no blocks, so there is nothing to attribute as private or shared.
      group.privateBytes = 0;
      continue;
    }
    if (group.entryCount < group.nlink) {
      // Links outside the measured set keep extents alive; deletion cannot be proven to reclaim.
      group.privateBytes = 0;
      sharedGroups += 1;
      continue;
    }
    const probe = group.probePath != null ? probeResults.get(group.probePath) : undefined;
    const privateSize = probe?.privateSize;
    if (privateSize == null) {
      // The probe missed this inode: its sharing is unknown, so its allocation counts as
      // shared rather than risking an overcounted reclaimable estimate.
      group.privateBytes = 0;
      sharedGroups += 1;
      probeMisses += 1;
      continue;
    }
    group.privateBytes = Math.min(privateSize, group.allocationBytes);
    if (group.privateBytes < group.allocationBytes) {
      sharedGroups += 1;
    }
  }
  privateBytes = [...groups.values()].reduce((sum, g) => sum + g.privateBytes, 0);
  return { privateBytes, sharedGroups, probeMisses };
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
    if (await collectDirectoryFiles(dir, stack, files)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads one directory into the measured set, pushing subdirectories onto the stack. Returns true
 * when the file cap was reached.
 */
async function collectDirectoryFiles(
  dir: string,
  stack: string[],
  files: string[]
): Promise<boolean> {
  let dirents;
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    // Unreadable directory: skipped, not fatal. The measured set stays self-consistent.
    return false;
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
 * Non-APFS fallback: sharing (hard links, reflinks) is not attributable from the measured set
 * alone, so only the honest totals are reported. No private/shared/reclaimable numbers are
 * synthesized: claiming an entire checkout private would overstate reclaimable space.
 */
function finalizeWithoutProbe(allocatedBytes: number, apparentBytes: number): WorkspaceStorageInfo {
  return {
    status: "ok",
    apparentBytes,
    allocatedBytes,
    cloneDetection: "unsupported",
  };
}

/**
 * Parses `mount` output (fstype is not exposed by statfsSync on macOS) and returns the fstype of
 * the filesystem mounted at the longest mount point that contains targetPath, or null when the
 * answer cannot be determined. Mount points escape spaces as \\040.
 */
function detectFstype(targetPath: string): Promise<string | null> {
  return readMountTable().then((mountOutput) => {
    if (mountOutput == null) {
      return null;
    }
    return selectFstype(mountOutput.split("\n"), path.resolve(targetPath));
  });
}

function readMountTable(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("mount", [], { encoding: "utf8", timeout: MOUNT_TIMEOUT_MS }, (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

/** Picks the fstype of the longest mount point that contains the resolved target path. */
function selectFstype(lines: string[], resolved: string): string | null {
  let best: { mountPoint: string; fstype: string } | null = null;
  for (const line of lines) {
    const entry = parseMountLine(line);
    if (!entry || !isPathWithin(entry.mountPoint, resolved)) {
      continue;
    }
    if (!best || entry.mountPoint.length > best.mountPoint.length) {
      best = entry;
    }
  }
  return best?.fstype ?? null;
}

/** True when targetPath is the mount point itself or lies underneath it. */
function isPathWithin(mountPoint: string, targetPath: string): boolean {
  return (
    mountPoint === targetPath ||
    targetPath.startsWith(mountPoint.endsWith("/") ? mountPoint : mountPoint + "/")
  );
}

function parseMountLine(line: string): { mountPoint: string; fstype: string } | null {
  const onIndex = line.indexOf(" on ");
  const parenIndex = line.lastIndexOf(" (");
  if (onIndex <= 0 || parenIndex < onIndex) {
    return null;
  }
  const mountPoint = decodeMountEscapes(line.slice(onIndex + 4, parenIndex));
  const fstype = line.slice(parenIndex + 2, line.indexOf(",", parenIndex) || line.length - 1);
  return { mountPoint, fstype };
}

function decodeMountEscapes(text: string): string {
  return text.replaceAll("\\040", " ").replaceAll("\\134", "\\").replaceAll("\\011", "\t");
}

let probeBinaryPromise: Promise<string | null> | undefined;

function getProbeBinary(): Promise<string | null> {
  probeBinaryPromise ??= compileProbeBinary();
  return probeBinaryPromise;
}

/**
 * Compiles the probe once per process into a private temp dir. Packaged builds ship no C source,
 * so a missing source file resolves to null and the measurement honestly reports clone detection
 * as unavailable instead of pretending.
 */
async function compileProbeBinary(): Promise<string | null> {
  let tempDir: string | undefined;
  try {
    // __dirname (not import.meta.dir): tsconfig.main.json's module target rejects import.meta,
    // and bun provides __dirname in both CJS and ESM transpilation.
    const sourcePath = path.resolve(__dirname, "../../../scripts/apfs-probe.c");
    // Reading the source proves it shipped; a packaged build without it reports unavailable.
    await fsp.readFile(sourcePath, "utf8");
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xum-apfs-probe-"));
    const binaryPath = path.join(tempDir, "probe");
    const compiled = await new Promise<boolean>((resolve) => {
      const child = spawn("/usr/bin/cc", ["-O2", "-o", binaryPath, sourcePath], {
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, PROBE_COMPILE_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (!compiled) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      tempDir = undefined;
      return null;
    }
    return binaryPath;
  } catch {
    if (tempDir !== undefined) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return null;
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
  return probeFileSet(binaryPath, files, signal);
}

function probeFileSet(
  binaryPath: string,
  files: string[],
  signal?: AbortSignal
): Promise<Map<string, FileProbeResult> | null> {
  return new Promise((resolve) => {
    const results = new Map<string, FileProbeResult>();
    const stdout = { buffer: "" };
    let settled = false;

    const child = spawn(binaryPath, [], { stdio: ["pipe", "pipe", "ignore"] });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, PROBE_RUN_TIMEOUT_MS);

    const onAbort = () => {
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (failure: string | null) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      resolve(failure === null ? results : null);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout.buffer += chunk;
      consumeProbeLines(stdout, results);
    });
    child.on("error", () => {
      finish("probe process failed to start");
    });
    child.on("close", (code) => {
      finish(signal?.aborted ? "aborted" : probeExitFailure(code));
    });

    feedProbePaths(child, files, () => finish("probe closed stdin early"));
  });
}

function probeExitFailure(code: number | null): string | null {
  return code === 0 ? null : `probe exited with code ${code ?? "signal"}`;
}

/** Consumes complete newline-delimited JSON lines out of the probe's buffered stdout. */
function consumeProbeLines(
  stdout: { buffer: string },
  results: Map<string, FileProbeResult>
): void {
  let newlineIndex = stdout.buffer.indexOf("\n");
  while (newlineIndex !== -1) {
    const line = stdout.buffer.slice(0, newlineIndex);
    stdout.buffer = stdout.buffer.slice(newlineIndex + 1);
    if (line.length > 0) {
      parseProbeLine(line, results);
    }
    newlineIndex = stdout.buffer.indexOf("\n");
  }
}

function parseProbeLine(line: string, results: Map<string, FileProbeResult>): void {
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

/**
 * Writes the length-prefixed paths to the probe's stdin, then closes it. The onEarlyClose
 * callback settles a run whose probe died before reading every path.
 */
interface ProbeChild {
  stdin: import("node:stream").Writable;
}

function feedProbePaths(child: ProbeChild, files: string[], onEarlyClose: () => void): void {
  const stdin = { closed: false };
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
    stdin.closed = true;
    child.stdin.end();
  };
  child.stdin.on("error", () => {
    // EPIPE after the probe exits early: the close handler settles the result.
    if (!stdin.closed) {
      onEarlyClose();
    }
  });
  writeChunk();
}
