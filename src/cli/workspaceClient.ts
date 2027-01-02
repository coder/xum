import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  WORKSPACE_BINDINGS_DIR,
  WORKSPACE_OWNER_LOCK,
  parseWorkspaceBinding,
} from "@/common/workspaceBinding";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { resolveXumEnvironmentValue } from "@/common/compat/legacyMux";
import { getXumHome } from "@/common/constants/paths";
import type { WorkspaceCliRouter } from "@/node/orpc/workspaceCli";
import { isErrnoWithCode, realpathKeepingBackslash } from "@/node/utils/fs";

export interface WorkspaceConnection {
  client: RouterClient<WorkspaceCliRouter>;
  parentId?: string;
  traceId?: string;
}

export function assertWorkspaceCliAllowed(env: NodeJS.ProcessEnv): void {
  if (resolveXumEnvironmentValue("WORKSPACE_SANDBOX", env) === "1") {
    throw new Error("Workspace commands are unavailable in the agent sandbox.");
  }
}

// Do not include parse errors, file contents or credential paths in diagnostics.
async function readBinding(file: string) {
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
      ) {
        throw new Error();
      }
      return parseWorkspaceBinding(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error(
      "Invalid or unavailable workspace connection file. Start a new workspace shell."
    );
  }
}

function serverAddress(baseUrl: string): URL {
  const url = URL.parse(baseUrl);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid Xum server address.");
  }
  return url;
}

function workspaceInstanceId(version: unknown): string | undefined {
  if (version != null && typeof version === "object" && "workspaceCliInstanceId" in version) {
    const id = version.workspaceCliInstanceId;
    if (typeof id === "string") return id;
  }
  return undefined;
}

async function connect(
  baseUrl: string,
  token?: string,
  instanceId?: string
): Promise<WorkspaceConnection["client"]> {
  const url = serverAddress(baseUrl);
  if (instanceId != null && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("A workspace connection requires a local Xum server.");
  }
  const base = url.href.replace(/\/+$/, "");
  // Probe without authorization. A stale binding must not hand its proof to another server.
  const version: unknown = await fetch(`${base}/version`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  })
    .then(async (response): Promise<unknown> => (response.ok ? response.json() : null))
    .catch(() => null);
  const actualId = workspaceInstanceId(version);
  if (!actualId || (instanceId != null && actualId !== instanceId)) {
    throw new Error(
      "Cannot verify the Xum workspace server. Check that it is running and up to date."
    );
  }
  const link = new RPCLink({
    origin: base,
    url: "/orpc",
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    fetch: (address, init) => fetch(address, { ...init, redirect: "error" }),
  });
  return createORPCClient<WorkspaceConnection["client"]>(link, { path: ["workspaceCli"] });
}

async function canonicalRoot(path: string) {
  try {
    return await realpathKeepingBackslash(path);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) return resolve(path);
    throw error;
  }
}

async function connectBoundWorkspace(
  root: string,
  workspaceId: string | undefined,
  file: string | undefined,
  traceId: string | undefined
): Promise<WorkspaceConnection> {
  if (!file || !workspaceId)
    throw new Error("Missing workspace connection. Start a new workspace shell.");
  const binding = await readBinding(file);
  if (
    binding.workspaceId !== workspaceId ||
    (await realpathKeepingBackslash(binding.root)) !== root
  ) {
    throw new Error("Workspace connection does not match this workspace or root.");
  }
  return {
    client: await connect(binding.baseUrl, binding.token, binding.instanceId),
    parentId: workspaceId,
    traceId,
  };
}

async function connectFromLock(
  root: string | undefined,
  parentId?: string
): Promise<WorkspaceConnection | null> {
  // eslint-disable-next-line no-restricted-syntax -- only person discovery needs the Zod server lock schema; xum tool must stay light
  const { ServerLockfile } = await import("@/node/services/serverLockfile");
  const home = root ?? getXumHome();
  const lock = new ServerLockfile(home);
  const data = await lock.read();
  if (data) return { client: await connect(data.baseUrl, data.token), parentId };
  // The lock reader treats stale, malformed and missing files alike. Only the last
  // means that this root has no server, and never when an inherited parent was requested.
  try {
    await lstat(lock.getLockPath());
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) throw error;
    if (parentId != null) throw new Error("The inherited parent requires a running Xum server.");
    try {
      await lstat(join(home, WORKSPACE_BINDINGS_DIR, WORKSPACE_OWNER_LOCK));
    } catch (ownerError) {
      if (isErrnoWithCode(ownerError, "ENOENT")) return null;
      throw ownerError;
    }
    throw new Error("The Xum root is already claimed, but its server is unavailable.");
  }
  throw new Error("The Xum server lock is stale or unreadable. Check the selected root.");
}

/** Null means no server is configured for this root, never a failed connection. */
export async function connectWorkspaceCli(
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceConnection | null> {
  assertWorkspaceCliAllowed(env);
  const value = (suffix: string) => resolveXumEnvironmentValue(suffix, env);
  const explicitRoot = value("ROOT");
  const root = explicitRoot === "" ? undefined : explicitRoot;
  const inherited = value("WORKSPACE_ROOT");
  const file = value("SERVER_AUTH_TOKEN_FILE");
  const traceId = value("TOOL_CALL_ID");
  const workspaceId = value("WORKSPACE_ID");
  if ([inherited, file, traceId].some((field) => field != null)) {
    if (!inherited) throw new Error("Missing workspace root. Start a new workspace shell.");
    const original = await canonicalRoot(inherited);
    // An explicit switch to another root drops both the parent and inherited endpoint.
    if (root && (await canonicalRoot(root)) !== original) return connectFromLock(root);
    return connectBoundWorkspace(original, workspaceId, file, traceId);
  }

  const serverUrl = value("SERVER_URL");
  if (serverUrl) {
    return { client: await connect(serverUrl, value("SERVER_AUTH_TOKEN")), parentId: workspaceId };
  }
  return connectFromLock(root, workspaceId);
}
