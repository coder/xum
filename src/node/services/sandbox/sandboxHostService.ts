/**
 * Sandbox Host Service (substrate 3 of the shared agent foundation).
 *
 * One home for persistent QuickJS guest mounts, keyed by scope. Plugin hooks
 * load each plugin's hooks.js into its own mount (hookService); the runtime
 * survives across hook invocations and turns, and is rebuilt when the
 * mount's grants or bridge identity change.
 *
 * WorkflowRunner intentionally keeps constructing runtimes through
 * IJSRuntimeFactory directly: its replay-safety must not regress, and it
 * already consumes the same abstract interface (migration note per handoff).
 */

import type { IJSRuntime, IJSRuntimeFactory } from "@/node/services/ptc/runtime";
import { resolveCapabilityGrants, type CapabilityGrants } from "@/common/types/capabilityGrants";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";

export interface AcquireMountOptions {
  /**
   * Factory for creating the guest runtime. Caller-provided (rather than a
   * service default) so this module never statically pulls the QuickJS WASM
   * stack: scope disposal must be importable from startup paths.
   */
  runtimeFactory: IJSRuntimeFactory;
  /** Stable scope identity. */
  scopeKey: string;
  /** Capability grants for this mount. Defaults to session-scope grants. */
  grants?: CapabilityGrants;
  /**
   * Identity of the guest's effective configuration (e.g. a source hash).
   * Guests can keep state in globals that survives re-registration, so a
   * changed identity rebuilds the mount: destroying the runtime is the only
   * reliable way to drop that state.
   */
  bridgeKey?: string;
}

export class SandboxMount {
  private disposed = false;

  constructor(
    public readonly runtime: IJSRuntime,
    public readonly grants: CapabilityGrants,
    /** Effective configuration identity; see AcquireMountOptions. */
    public readonly bridgeKey?: string
  ) {}

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runtime.dispose();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }
}

/** Stable identity for a grant set, used to detect grant changes on reuse. */
function grantsKey(grants: CapabilityGrants): string {
  const allow = grants.bridgeTools.allow;
  const tools = allow === "all" ? "all" : [...allow].sort().join(",");
  return `${grants.version}|${tools}`;
}

export class SandboxHostService {
  private readonly persistentMounts = new Map<string, SandboxMount>();
  /** Per-scope mutex serializing acquisition, leased runs, and disposal.
   * Kept for the process lifetime (bounded by scope count). */
  private readonly scopeLocks = new Map<string, AsyncMutex>();

  private lockFor(scopeKey: string): AsyncMutex {
    let lock = this.scopeLocks.get(scopeKey);
    if (!lock) {
      lock = new AsyncMutex();
      this.scopeLocks.set(scopeKey, lock);
    }
    return lock;
  }

  /**
   * Run `fn` with the scope's persistent mount while HOLDING the scope lock
   * from acquisition through execution, so a concurrent grants/bridge change
   * or scope disposal cannot dispose the mount under `fn`. Concurrent first
   * acquisitions share one mount.
   */
  async withPersistentMount<T>(
    options: AcquireMountOptions,
    fn: (mount: SandboxMount) => Promise<T>
  ): Promise<T> {
    const grants = options.grants ?? resolveCapabilityGrants({ scope: "session" });
    await using _guard = await this.lockFor(options.scopeKey).acquire();
    const mount = await this.acquirePersistentMountLocked(options, grants);
    return await fn(mount);
  }

  /** Get-or-create the persistent mount for a scope. Caller must hold the scope lock. */
  private async acquirePersistentMountLocked(
    options: AcquireMountOptions,
    grants: CapabilityGrants
  ): Promise<SandboxMount> {
    const scopeKey = options.scopeKey;
    const existing = this.persistentMounts.get(scopeKey);
    if (existing && !existing.isDisposed) {
      if (
        grantsKey(existing.grants) === grantsKey(grants) &&
        existing.bridgeKey === options.bridgeKey
      ) {
        return existing;
      }
      // Effective grants OR configuration changed between requests: a mount
      // must never outlive its capability boundary, so rebuild it below.
      this.persistentMounts.delete(scopeKey);
      existing.dispose();
    }
    const runtime = await options.runtimeFactory.create();
    const mount = new SandboxMount(runtime, grants, options.bridgeKey);
    this.persistentMounts.set(scopeKey, mount);
    return mount;
  }

  /**
   * Drop a scope: dispose its runtime. An in-flight leased run finishes first
   * (the lock serializes).
   */
  async dropScope(scopeKey: string): Promise<void> {
    await using _guard = await this.lockFor(scopeKey).acquire();
    const mount = this.persistentMounts.get(scopeKey);
    this.persistentMounts.delete(scopeKey);
    // The scope lock stays in the map (see scopeLocks doc): deleting it while
    // waiters hold references could let two locks govern the same scope.
    if (mount && !mount.isDisposed) {
      mount.dispose();
    }
  }

  disposeAll(): void {
    for (const mount of this.persistentMounts.values()) {
      mount.dispose();
    }
    this.persistentMounts.clear();
  }
}

/**
 * Process-wide host singleton (mirrors eventSpine). Production consumer:
 * plugin hook mounts. Tests construct their own instances.
 */
export const sandboxHostService = new SandboxHostService();
