import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { jwtVerify, SignJWT, type JWTPayload } from "jose";
import { resolveAgentSandboxSettings } from "@/common/config/schemas/agentSandbox";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { CliOrigin } from "@/common/orpc/schemas/workspaceCli";
import type { Workspace } from "@/common/types/project";
import { isWorkspaceArchived } from "@/common/utils/archive";
import {
  WORKSPACE_BINDINGS_DIR,
  WORKSPACE_OWNER_LOCK,
  type WorkspaceBinding,
} from "@/common/workspaceBinding";
import type { Config, ProjectsConfig } from "@/node/config";
import { withProjectRegistrationFileLock } from "@/node/config/projectRegistrationLock";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { acquireProcessFileLock, type ProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { realpathKeepingBackslash } from "@/node/utils/fs";

const ALGORITHM = "HS256";
const AUDIENCE = "xum-workspace-cli";
const TYPE = "xum-workspace+jwt";
const LIFETIME = 60 * 60;
const REFRESH_MS = LIFETIME * 1000 * 0.8;
const RETRY_MS = 30_000;

type Origin = Extract<CliOrigin, { kind: "workspace" }>;
interface Publication {
  origin: Origin;
  file: string;
  refreshAt: number;
  readers: Map<AbortController, number>;
}
interface Endpoint {
  baseUrl: string;
  installationId: string;
  root: string;
  directory: string;
  lock: ProcessFileLock;
}

function isPrivateToOwner(stat: fs.Stats): boolean {
  return !process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

// A multi-project command is subject to every constituent project's sandbox.
function isSandboxed(config: ProjectsConfig, projectPath: string, workspace: Workspace): boolean {
  for (const key of [projectPath, ...(workspace.projects ?? []).map((ref) => ref.projectPath)]) {
    const parent = config.projects.get(key)?.parentProjectPath ?? key;
    if (
      resolveAgentSandboxSettings(config.agentSandbox, config.projects.get(parent)?.agentSandbox)
        .enabled
    )
      return true;
  }
  return false;
}

function bindingLifetime({ iat, exp }: JWTPayload) {
  if (typeof iat !== "number" || !Number.isSafeInteger(iat) || exp !== iat + LIFETIME) return;
  const issuedAt = iat * 1000;
  const expiresAt = exp * 1000;
  if (issuedAt > Date.now() || expiresAt <= Date.now()) return;
  return { issuedAt, expiresAt };
}

function bindingClaims(payload: JWTPayload, instanceId: string) {
  const { sub, generation, aud } = payload;
  if (
    !sub ||
    typeof sub !== "string" ||
    typeof generation !== "string" ||
    payload.instanceId !== instanceId ||
    aud !== AUDIENCE
  )
    return;
  const lifetime = bindingLifetime(payload);
  if (!lifetime) return;
  return { workspaceId: sub, generation, ...lifetime };
}

function publication(endpoint: Endpoint, workspaceId: string, generation: string): Publication {
  // Do not interpolate legacy workspace IDs or user-edited config into file names.
  const name = createHash("sha256")
    .update(JSON.stringify([endpoint.installationId, workspaceId, generation]))
    .digest("hex");
  return {
    origin: { kind: "workspace", workspaceId, generation },
    file: path.join(endpoint.directory, `${name}.json`),
    refreshAt: 0,
    readers: new Map(),
  };
}

function unavailable(): Error {
  return new Error("Workspace CLI access unavailable");
}

/** One owner per installation. The key lives only for this backend incarnation. */
export class WorkspaceBindings {
  readonly instanceId = randomUUID();
  private readonly key = randomBytes(32);
  private readonly mutex = new AsyncMutex();
  private readonly published = new Map<string, Publication>();
  private readonly retired = new Set<string>();
  private cleanup = Promise.resolve();
  private endpoint?: Endpoint;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(private readonly config: Config) {}

  private eligible(config: ProjectsConfig, id: string): Workspace | undefined {
    const entry = this.config.findRegisteredWorkspace(id, config);
    if (!entry) return;
    const { workspace, projectPath } = entry;
    const { type } = workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG;
    if (
      (type !== "local" && type !== "worktree") ||
      isWorkspaceArchived(workspace.archivedAt, workspace.unarchivedAt) ||
      isSandboxed(config, projectPath, workspace)
    )
      return;
    return workspace;
  }

  async setEndpoint(baseUrl: string): Promise<void> {
    await using _lock = await this.mutex.acquire();
    if (this.stopped) throw unavailable();
    if (!this.endpoint) {
      const installationId = await this.config.getInstallationId();
      const root = await realpathKeepingBackslash(this.config.rootDir);
      const directory = path.join(root, WORKSPACE_BINDINGS_DIR);
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      const stat = await fs.promises.lstat(directory);
      if (!stat.isDirectory() || !isPrivateToOwner(stat)) throw unavailable();
      const lock = await acquireProcessFileLock({
        lockPath: path.join(directory, WORKSPACE_OWNER_LOCK),
        label: "workspace CLI owner",
        timeoutMs: 250,
      });
      try {
        const endpoint = { baseUrl, root, directory, installationId, lock };
        await this.recover(endpoint);
        this.unsubscribe = this.config.onConfigChanged(() => this.invalidate());
        this.endpoint = endpoint;
      } catch (error) {
        await lock[Symbol.asyncDispose]();
        throw error;
      }
    } else {
      this.endpoint.baseUrl = baseUrl;
      for (const entry of this.published.values()) entry.refreshAt = 0;
    }
    await this.rotate(this.endpoint);
  }

  /** Reissue only files that belonged to this installation and still match a live generation. */
  private async recover(endpoint: Endpoint): Promise<void> {
    const names = new Set(await fs.promises.readdir(endpoint.directory));
    this.restorePublications(endpoint, names);
    for (const name of names) {
      if (/^(?:[a-f0-9]{64}\.json|[a-f0-9-]{36}\.tmp)$/.test(name)) {
        await fs.promises.unlink(path.join(endpoint.directory, name));
      }
    }
  }

  private restorePublications(endpoint: Endpoint, names: Set<string>): void {
    const config = this.config.loadConfigOrDefault({ throwOnError: true });
    for (const project of config.projects.values()) {
      for (const { id, workspaceCliGeneration: generation } of project.workspaces) {
        if (!id || !generation) continue;
        const entry = publication(endpoint, id, generation);
        if (this.eligible(config, id) && names.delete(path.basename(entry.file))) {
          this.published.set(id, entry);
        } else {
          // A backup of config alone cannot resurrect a withdrawn binding.
          this.retired.add(generation);
        }
      }
    }
  }

  private currentEndpoint(): Endpoint | undefined {
    return this.stopped ? undefined : this.endpoint;
  }

  private assignGeneration(
    workspaceId: string,
    previous: Workspace["workspaceCliGeneration"],
    next: string
  ): Promise<void> {
    return this.config.editConfigIfChanged((config) => {
      const fresh = this.eligible(config, workspaceId);
      if (!fresh || fresh.workspaceCliGeneration !== previous || this.stopped) throw unavailable();
      fresh.workspaceCliGeneration = next;
      return config;
    });
  }

  async envFor(workspaceId: string): Promise<Record<string, string>> {
    await using _lock = await this.mutex.acquire();
    const endpoint = this.currentEndpoint();
    if (!endpoint) throw unavailable();
    const workspace = this.eligible(this.config.loadConfigOrDefault(), workspaceId);
    if (!workspace) throw unavailable();
    let generation = workspace.workspaceCliGeneration;
    if (!generation || this.retired.has(generation)) {
      const next = randomUUID();
      await this.assignGeneration(workspaceId, generation, next);
      generation = next;
    }
    let entry = this.published.get(workspaceId);
    if (entry?.origin.generation !== generation) {
      this.invalidate();
      await this.cleanup;
      entry = publication(endpoint, workspaceId, generation);
      this.published.set(workspaceId, entry);
    }
    try {
      await this.publishIfDue(endpoint, entry);
      if (!this.active(entry)) throw unavailable();
      return {
        XUM_SERVER_AUTH_TOKEN_FILE: entry.file,
        XUM_WORKSPACE_ROOT: endpoint.root,
        XUM_WORKSPACE_ID: workspaceId,
      };
    } finally {
      this.schedule();
    }
  }

  async refresh(): Promise<void> {
    await using _lock = await this.mutex.acquire();
    const endpoint = this.currentEndpoint();
    if (endpoint) await this.rotate(endpoint);
  }

  private async rotate(endpoint: Endpoint): Promise<void> {
    this.invalidate();
    let failed = false;
    for (const entry of this.published.values()) {
      // A sleeping laptop can wake with expired readers but their timers still paused.
      for (const [reader, expiry] of entry.readers) {
        if (Date.now() >= expiry) reader.abort();
      }
      try {
        await this.publishIfDue(endpoint, entry);
      } catch {
        // One inaccessible file must not starve renewal of the remaining workspaces.
        if (this.active(entry)) failed = true;
      }
    }
    await this.cleanup;
    this.schedule();
    if (failed) throw unavailable();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.stopped || !this.published.size) return;
    let next = Infinity;
    for (const entry of this.published.values()) next = Math.min(next, entry.refreshAt);
    this.timer = setTimeout(
      () => {
        // rotate reschedules on failure too. Keep filesystem errors out of agent diagnostics.
        this.refresh().catch(() => undefined);
      },
      Math.max(0, next - Date.now()) || RETRY_MS
    );
    this.timer.unref();
  }

  private async publishIfDue(endpoint: Endpoint, entry: Publication): Promise<void> {
    if (Date.now() < entry.refreshAt) {
      const stat = await fs.promises.lstat(entry.file).catch(() => undefined);
      if (stat?.isFile() && isPrivateToOwner(stat)) return;
    }
    entry.refreshAt = 0;
    const { workspaceId, generation } = entry.origin;
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ generation, instanceId: this.instanceId })
      .setProtectedHeader({ alg: ALGORITHM, typ: TYPE })
      .setIssuer(endpoint.installationId)
      .setAudience(AUDIENCE)
      .setSubject(workspaceId)
      .setIssuedAt(now)
      .setExpirationTime(now + LIFETIME)
      .sign(this.key);
    const binding: WorkspaceBinding = {
      root: endpoint.root,
      baseUrl: endpoint.baseUrl,
      instanceId: this.instanceId,
      installationId: endpoint.installationId,
      workspaceId,
      generation,
      token,
    };
    const temp = path.join(endpoint.directory, `${randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(temp, JSON.stringify(binding), { mode: 0o600, flag: "wx" });
      // Hold the same lock as archive/removal across the generation check and publication.
      await withProjectRegistrationFileLock(endpoint.root, async (lock) => {
        await lock.assertStillOwned();
        await endpoint.lock.assertStillOwned();
        if (!this.active(entry)) throw unavailable();
        await fs.promises.rename(temp, entry.file);
        entry.refreshAt = now * 1000 + REFRESH_MS;
      });
    } catch {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw unavailable();
    }
  }

  private active(entry: Publication, config = this.config.loadConfigOrDefault()): boolean {
    const { workspaceId, generation } = entry.origin;
    return (
      !this.stopped &&
      this.published.get(workspaceId) === entry &&
      this.eligible(config, workspaceId)?.workspaceCliGeneration === generation
    );
  }

  private invalidate(): void {
    if (this.stopped || !this.published.size) return;
    const config = this.config.loadConfigOrDefault();
    for (const [id, entry] of this.published) {
      if (!this.active(entry, config)) {
        this.published.delete(id);
        this.retired.add(entry.origin.generation);
        for (const reader of entry.readers.keys()) reader.abort();
        // Revoke immediately; join cleanup before handing the directory to another owner.
        this.cleanup = this.cleanup
          .then(() => fs.promises.unlink(entry.file))
          .catch(() => undefined);
      }
    }
  }

  async authenticate(token: string) {
    const endpoint = this.currentEndpoint();
    if (!endpoint) return;
    const verified = await jwtVerify(token, this.key, {
      algorithms: [ALGORITHM],
      issuer: endpoint.installationId,
      audience: AUDIENCE,
      typ: TYPE,
      requiredClaims: ["sub", "iat", "exp", "generation", "instanceId"],
      maxTokenAge: LIFETIME,
    }).catch(() => undefined);
    if (!verified) return;
    const claims = bindingClaims(verified.payload, this.instanceId);
    if (!claims) return;
    const entry = this.published.get(claims.workspaceId);
    if (claims.generation !== entry?.origin.generation || !this.active(entry)) return;
    return this.trackReader(entry, claims.issuedAt, claims.expiresAt);
  }

  private trackReader(entry: Publication, issuedAt: number, expiresAt: number) {
    const reader = new AbortController();
    entry.readers.set(reader, expiresAt);
    const timer = setTimeout(() => reader.abort(), expiresAt - Date.now());
    timer.unref();
    const dispose = () => {
      clearTimeout(timer);
      entry.readers.delete(reader);
    };
    reader.signal.addEventListener("abort", dispose, { once: true });
    const assertActive = () => {
      if (
        !entry.readers.has(reader) ||
        Date.now() < issuedAt ||
        Date.now() >= expiresAt ||
        !this.active(entry)
      ) {
        reader.abort();
        throw unavailable();
      }
    };
    return { origin: { ...entry.origin }, signal: reader.signal, expiresAt, assertActive, dispose };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const entry of this.published.values())
      for (const reader of entry.readers.keys()) reader.abort();
    await using _lock = await this.mutex.acquire();
    this.unsubscribe?.();
    const endpoint = this.endpoint;
    this.endpoint = undefined;
    await this.cleanup;
    await endpoint?.lock[Symbol.asyncDispose]();
  }
}
