import * as fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";
import { getErrorMessage } from "@/common/utils/errors";
import { AsyncSemaphore } from "@/node/utils/concurrency/asyncSemaphore";
import { isErrnoWithCode } from "@/node/utils/fs";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { isWorktreeRuntime } from "@/common/types/runtime";
import { resolveManagedCheckout } from "./keptWorktreeCleanup";
import { apfsPrivateSizes } from "./apfsPrivateSizes";

export type { WorkspaceStorageInfo };

const MAX_ENTRIES = 200_000;
const scanSlots = new AsyncSemaphore(2);

interface InodeGroup {
  path: string;
  ino: number;
  links: number;
  entries: number;
  allocated: number;
}

async function* regularFiles(root: string, signal?: AbortSignal) {
  let remaining = MAX_ENTRIES;
  const directories = [root];
  for (const directory of directories) {
    signal?.throwIfAborted();
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory()) throw new Error("checkout path is not a directory");
    const entries = await fs.opendir(directory);
    for await (const entry of entries) {
      signal?.throwIfAborted();
      if (--remaining < 0) throw new Error(`Checkout exceeds the ${MAX_ENTRIES}-entry scan limit`);
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(file);
      if (entry.isFile()) yield file;
    }
  }
}

async function collectInodes(root: string, signal?: AbortSignal) {
  let apparentBytes = 0;
  let allocatedBytes = 0;
  const groups = new Map<string, InodeGroup>();
  for await (const file of regularFiles(root, signal)) {
    const info = await fs.lstat(file);
    if (!info.isFile()) throw new Error("Checkout changed during measurement");
    apparentBytes += info.size;
    const key = `${info.dev}:${info.ino}`;
    const group = groups.get(key);
    if (group) {
      group.entries++;
    } else {
      // POSIX st_blocks is measured in 512-byte units, not in filesystem blocks.
      const allocated = info.blocks * 512;
      allocatedBytes += allocated;
      groups.set(key, { path: file, ino: info.ino, links: info.nlink, entries: 1, allocated });
    }
  }
  return { apparentBytes, allocatedBytes, groups: [...groups.values()] };
}

function sharing(
  groups: InodeGroup[],
  lines: string[],
  allocatedBytes: number
): Partial<WorkspaceStorageInfo> {
  let privateBytes = 0;
  let sharedFileCount = 0;
  for (const [index, group] of groups.entries()) {
    const [ino, links, bytes] = lines[index].split(":").map(Number);
    if (ino !== group.ino || links !== group.links || !Number.isSafeInteger(bytes) || bytes < 0) {
      return { cloneDetection: "unavailable" };
    }
    // APFS private size can be positive even when another checkout retains a hard link.
    const exclusive = group.entries === links ? Math.min(bytes, group.allocated) : 0;
    privateBytes += exclusive;
    if (exclusive < group.allocated) sharedFileCount++;
  }
  return {
    cloneDetection: "apfs",
    privateBytes,
    sharedBytes: allocatedBytes - privateBytes,
    sharedFileCount,
    reclaimableEstimateBytes: privateBytes,
  };
}

export async function measureWorkspaceStorage(
  root: string,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  const slot = await scanSlots.acquire();
  try {
    const { groups, allocatedBytes, apparentBytes } = await collectInodes(root, signal);
    const sizes = await apfsPrivateSizes(
      root,
      groups.map((group) => group.path),
      signal
    );
    signal?.throwIfAborted();
    return {
      status: "ok",
      allocatedBytes,
      apparentBytes,
      ...(typeof sizes === "string"
        ? { cloneDetection: sizes }
        : sharing(groups, sizes, allocatedBytes)),
    };
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) return { status: "missing" };
    return { status: "unknown", error: getErrorMessage(error) };
  } finally {
    slot.release();
  }
}

async function measureCheckout(
  workspace: FrontendWorkspaceMetadata | undefined,
  measurements: Map<string, Promise<WorkspaceStorageInfo>>,
  signal?: AbortSignal
): Promise<WorkspaceStorageInfo> {
  if (!workspace || workspace.transcriptOnly) return { status: "missing" };
  if (!isWorktreeRuntime(workspace.runtimeConfig) || workspace.kind === "scratch")
    return { status: "unsupported" };
  const checkout = await resolveManagedCheckout(workspace);
  if (!checkout.success) return { status: "unknown", error: checkout.error };
  const measurement =
    measurements.get(checkout.data) ?? measureWorkspaceStorage(checkout.data, signal);
  measurements.set(checkout.data, measurement);
  return measurement;
}

export async function measureWorkspaceBatch(
  workspaces: readonly FrontendWorkspaceMetadata[],
  ids: readonly string[],
  signal?: AbortSignal
): Promise<Record<string, WorkspaceStorageInfo>> {
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const measurements = new Map<string, Promise<WorkspaceStorageInfo>>();
  const results = new Map<string, WorkspaceStorageInfo>();
  const pending = new Set(ids).values();
  async function worker() {
    for (const id of pending) {
      signal?.throwIfAborted();
      results.set(id, await measureCheckout(byId.get(id), measurements, signal));
    }
  }
  await Promise.all([worker(), worker()]);
  signal?.throwIfAborted();
  return Object.fromEntries(results);
}
