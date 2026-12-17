/**
 * QuickJS-heavy suite: keep out of broad Bun filters (runs isolated in CI,
 * see .github/workflows: isolated_unit_tests).
 */
import { describe, expect, spyOn, test } from "bun:test";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { LEAST_PRIVILEGE_GRANTS } from "@/common/types/capabilityGrants";
import {
  SandboxHostService,
  type AcquireMountOptions,
  type SandboxMount,
} from "./sandboxHostService";

const runtimeFactory = new QuickJSRuntimeFactory();

function lease(
  host: SandboxHostService,
  options: Partial<AcquireMountOptions> & { scopeKey: string }
): Promise<SandboxMount> {
  return host.withPersistentMount({ runtimeFactory, ...options }, (mount) =>
    Promise.resolve(mount)
  );
}

describe("SandboxHostService", () => {
  test("a scope's mount keeps guest globals across leases", async () => {
    const host = new SandboxHostService();
    try {
      const first = await host.withPersistentMount(
        { runtimeFactory, scopeKey: "ws-persist" },
        async (mount) => {
          expect(
            (await mount.runtime.eval("globalThis.counter = 41; return counter;")).result
          ).toBe(41);
          return mount;
        }
      );
      const second = await host.withPersistentMount(
        { runtimeFactory, scopeKey: "ws-persist" },
        async (mount) => {
          expect((await mount.runtime.eval("counter += 1; return counter;")).result).toBe(42);
          return mount;
        }
      );
      expect(second).toBe(first);
    } finally {
      host.disposeAll();
    }
  });

  test("concurrent first leases share one mount (no double runtime creation)", async () => {
    const host = new SandboxHostService();
    const create = spyOn(runtimeFactory, "create");
    try {
      const [a, b] = await Promise.all([
        lease(host, { scopeKey: "ws-race" }),
        lease(host, { scopeKey: "ws-race" }),
      ]);
      expect(b).toBe(a);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      host.disposeAll();
    }
  });

  test("withPersistentMount holds the lease: a concurrent drop waits for fn to finish", async () => {
    const host = new SandboxHostService();
    const order: string[] = [];
    let releaseFn: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    let entered: (() => void) | undefined;
    const fnEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const run = host.withPersistentMount(
      { runtimeFactory, scopeKey: "ws-lease" },
      async (mount) => {
        order.push("fn-start");
        entered?.();
        await gate;
        // The drop started while fn held the lease and must queue behind it.
        expect(mount.isDisposed).toBe(false);
        const result = await mount.runtime.eval("return 7;");
        order.push("fn-end");
        return result;
      }
    );
    await fnEntered;
    const drop = host.dropScope("ws-lease").then(() => order.push("dropped"));
    releaseFn?.();
    expect((await run).result).toBe(7);
    await drop;
    expect(order).toEqual(["fn-start", "fn-end", "dropped"]);
  });

  test("dropScope disposes the mount; the next lease starts a fresh runtime", async () => {
    const host = new SandboxHostService();
    try {
      const dropped = await host.withPersistentMount(
        { runtimeFactory, scopeKey: "ws-drop" },
        async (mount) => {
          await mount.runtime.eval("globalThis.leftover = 1; return true;");
          return mount;
        }
      );
      await host.dropScope("ws-drop");
      expect(dropped.isDisposed).toBe(true);

      const fresh = await host.withPersistentMount(
        { runtimeFactory, scopeKey: "ws-drop" },
        async (mount) => {
          expect((await mount.runtime.eval("return typeof globalThis.leftover;")).result).toBe(
            "undefined"
          );
          return mount;
        }
      );
      expect(fresh).not.toBe(dropped);
    } finally {
      host.disposeAll();
    }
  });

  test("changed grants or bridge identity rebuild the mount", async () => {
    const host = new SandboxHostService();
    try {
      const full = await lease(host, { scopeKey: "ws-change", bridgeKey: "v1" });
      const narrowed = await lease(host, {
        scopeKey: "ws-change",
        bridgeKey: "v1",
        grants: LEAST_PRIVILEGE_GRANTS,
      });
      expect(narrowed).not.toBe(full);
      expect(full.isDisposed).toBe(true);
      expect(narrowed.grants).toBe(LEAST_PRIVILEGE_GRANTS);

      const edited = await lease(host, {
        scopeKey: "ws-change",
        bridgeKey: "v2",
        grants: LEAST_PRIVILEGE_GRANTS,
      });
      expect(edited).not.toBe(narrowed);
      expect(narrowed.isDisposed).toBe(true);

      // Unchanged grants and identity reuse the live mount.
      expect(
        await lease(host, {
          scopeKey: "ws-change",
          bridgeKey: "v2",
          grants: LEAST_PRIVILEGE_GRANTS,
        })
      ).toBe(edited);
    } finally {
      host.disposeAll();
    }
  });
});
