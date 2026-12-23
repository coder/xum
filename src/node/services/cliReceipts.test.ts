import assert from "node:assert/strict";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { DisposableTempDir } from "./tempDir";
import { CliReceipts, type CliCallbacks } from "./cliReceipts";

const person = { kind: "person" } as const;
function send() {
  return {
    kind: "send",
    input: { requestId: randomUUID(), workspaceId: "other", message: "question" },
  } as const;
}
function fixture(root: string) {
  const open = () => new CliReceipts(root);
  return { store: open(), open };
}

describe("CLI receipts", () => {
  test("concurrent retries dispatch once and a restart returns the original answer", async () => {
    using root = new DisposableTempDir("cli-requests");
    const { store, open } = fixture(root.path);
    const op = send();
    const { requestId, workspaceId } = op.input;
    let calls = 0;
    const dispatch = async (callbacks: CliCallbacks) => {
      calls++;
      await callbacks.started(workspaceId);
      await callbacks.dispatched?.(workspaceId, "exact-row");
      await callbacks.finish({
        state: "completed",
        answer: "first answer",
        requestId,
        workspaceId,
      });
      return { workspaceId, state: "running" as const };
    };
    const result = await Promise.all([
      store.submit(op, person, dispatch),
      store.submit(op, person, dispatch),
    ]);
    expect(result[0]).toMatchObject({ state: "completed", answer: "first answer" });
    expect(result[1]).toEqual(result[0]);
    const next = open();
    await next.finish({ state: "stopped", error: "too late", requestId, workspaceId });
    expect(await next.submit(op, person, dispatch)).toEqual(result[0]);
    await assert.rejects(
      next.submit({ ...op, input: { ...op.input, message: "different" } }, person, dispatch),
      /conflict/i
    );
    await assert.rejects(
      next.submit(op, { kind: "workspace", workspaceId: "peer", generation: "new" }, dispatch),
      /conflict/i
    );
    expect(calls).toBe(1);
  });
  test("unrelated completions and a disconnected reader do not settle another send", async () => {
    using root = new DisposableTempDir("cli-requests");
    const { store } = fixture(root.path);
    const op = send();
    const { requestId, workspaceId } = op.input;
    const dispatch = () => Promise.resolve({ workspaceId, state: "queued" as const });
    await store.submit(op, person, dispatch);
    const other = send();
    await store.submit(other, person, dispatch);
    const close = new AbortController();
    const first = store.follow(requestId, close.signal);
    const second = store.follow(requestId, new AbortController().signal);
    expect((await first.next()).value).toMatchObject({ state: "queued" });
    expect((await second.next()).value).toMatchObject({ state: "queued" });
    const done = first.next();
    close.abort();
    expect((await done).done).toBe(true);
    await store.finish({
      requestId: other.input.requestId,
      workspaceId,
      state: "completed",
      answer: "other",
    });
    await store.finish({ requestId, workspaceId, state: "completed", answer: "right" });
    expect((await second.next()).value).toMatchObject({ state: "completed", answer: "right" });
    expect((await second.next()).done).toBe(true);
  });
  test("a reserved creation whose process disappeared is never relaunched", async () => {
    using root = new DisposableTempDir("cli-requests");
    const { store, open } = fixture(root.path);
    const op = { kind: "run", input: { requestId: randomUUID(), message: "work" } } as const;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const submit = store.submit(op, person, async () => {
      entered.resolve();
      await release.promise;
      return { workspaceId: "created", state: "running" };
    });
    await entered.promise;
    try {
      await assert.rejects(
        open().submit(op, person, () => Promise.reject(new Error("second dispatch"))),
        /unknown/i
      );
    } finally {
      release.resolve();
      await submit;
    }
  });
});
