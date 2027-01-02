import { ORPCError } from "@orpc/server";
import { expect, mock, test } from "bun:test";
import type { CliReceipt } from "@/common/orpc/schemas/workspaceCli";
import { CliRunWakes } from "./cliRunWakes";
import { DisposableTempDir } from "./tempDir";
import { TerminalAttentionStore } from "./terminalAttentionStore";

const owner = "source";
const target = { requestId: "request", workspaceId: "child" };

function fixture(root: string, receipt: () => CliReceipt) {
  const store = new TerminalAttentionStore({ sessionsDir: root });
  const scheduleDrain = mock((_ownerWorkspaceId: string) => undefined);
  let idle: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const open = () => {
    const wakes = new CliRunWakes({
      store: () => store,
      scheduleDrain,
      isWorking: () => idle != null,
      waitUntilIdle: () => idle?.promise ?? Promise.resolve(),
    });
    wakes.setReceiptReader(() => Promise.resolve().then(receipt));
    return wakes;
  };
  const ended = async (wakes: CliRunWakes) =>
    (await wakes.listEnded(await store.listPending(owner))).map(({ outcome }) => outcome.state);
  const setWorking = () => (idle = Promise.withResolvers<void>());
  const setIdle = () => {
    idle?.resolve();
    idle = undefined;
  };
  return { store, open, ended, scheduleDrain, setWorking, setIdle };
}

test("a wake waits for its run's outcome and survives a restart before and after it", async () => {
  using root = new DisposableTempDir("cli-run-wakes");
  let receipt: CliReceipt = { ...target, state: "running" };
  const { open, ended, store } = fixture(root.path, () => receipt);
  await open().expect(owner, target.requestId);
  expect(await ended(open())).toEqual([]);
  expect(await store.listPendingOwnerWorkspaceIds()).toEqual([owner]);
  receipt = { ...target, state: "failed", error: "quota" };
  expect(await ended(open())).toEqual(["failed"]);
});

test("a wait keeps the wake back, and only a wait that got no answer gives it back", async () => {
  using root = new DisposableTempDir("cli-run-wakes");
  const receipt: CliReceipt = { ...target, state: "completed", answer: "done" };
  const { open, ended, scheduleDrain } = fixture(root.path, () => receipt);
  const wakes = open();
  await wakes.expect(owner, target.requestId);
  {
    using _otherWorkspace = wakes.hold("peer", target.requestId);
    expect(await ended(wakes)).toEqual(["completed"]);
  }
  {
    using _killed = wakes.hold(owner, target.requestId);
    {
      using _other = wakes.hold(owner, target.requestId);
    }
    expect(await ended(wakes)).toEqual([]);
  }
  expect(scheduleDrain).toHaveBeenLastCalledWith(owner);
  expect(await ended(wakes)).toEqual(["completed"]);
  scheduleDrain.mockClear();
  {
    using reader = wakes.hold(owner, target.requestId);
    await reader.delivered();
  }
  expect(scheduleDrain).not.toHaveBeenCalled();
  expect(await ended(wakes)).toEqual([]);
});

test("a request without a workspace is dropped, and an unreadable receipt is tried again", async () => {
  using root = new DisposableTempDir("cli-run-wakes");
  let error: Error = new Error("unreadable");
  const { open, ended, store } = fixture(root.path, () => {
    throw error;
  });
  const wakes = open();
  await wakes.expect(owner, target.requestId);
  expect(await ended(wakes)).toEqual([]);
  expect(await store.listPending(owner)).toHaveLength(1);
  error = new ORPCError("CONFLICT");
  expect(await ended(wakes)).toEqual([]);
  expect(await store.listPending(owner)).toEqual([]);
});

test("only a completed run wakes its source while the run's workspace still works", async () => {
  using root = new DisposableTempDir("cli-run-wakes");
  let receipt: CliReceipt = { ...target, state: "unknown", error: "restarted" };
  const { open, ended, scheduleDrain, setWorking, setIdle } = fixture(root.path, () => receipt);
  const drained = Promise.withResolvers<void>();
  scheduleDrain.mockImplementation(() => {
    drained.resolve();
    return undefined;
  });
  const wakes = open();
  await wakes.expect(owner, target.requestId);
  setWorking();
  expect(await ended(wakes)).toEqual([]);
  expect(await ended(wakes)).toEqual([]);
  setIdle();
  await drained.promise;
  expect(scheduleDrain).toHaveBeenCalledTimes(1);
  expect(await ended(wakes)).toEqual(["unknown"]);
  setWorking();
  receipt = { ...target, state: "completed", answer: "done" };
  expect(await ended(wakes)).toEqual(["completed"]);
});
