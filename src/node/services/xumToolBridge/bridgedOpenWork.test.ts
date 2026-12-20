/**
 * The cap on the work bridged calls keep open per caller workspace (bridgedOpenWork.ts), through
 * the bridge's `call` operation. The stand-ins wait for their report or their call's abort, the
 * signal the bridge fires when the CLI process dies or its trace is revoked.
 */
import { describe, expect, test } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { BridgedHolders } from "./bridgedHolders";
import { BRIDGED_OPEN_WORK_MAX, BridgedOpenWork } from "./bridgedOpenWork";
import { BashCallResultTake, type BridgeCall } from "./workspaceTraces";
import { BRIDGE_OPS, BridgeRefusal } from "./xumToolBridgeService";

type Resolvers<T> = ReturnType<typeof Promise.withResolvers<T>>;

function setup() {
  const started = new Map<string, Resolvers<void>>();
  const reports = new Map<string, Resolvers<string>>();
  const signalFor = <T>(map: Map<string, Resolvers<T>>, name: string) => {
    let entry = map.get(name);
    if (entry === undefined) {
      entry = Promise.withResolvers<T>();
      map.set(name, entry);
    }
    return entry;
  };
  const blockOn = async (name: string, signal: AbortSignal | undefined): Promise<string> => {
    signalFor(started, name).resolve();
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Interrupted")));
    });
    return await Promise.race([signalFor(reports, name).promise, aborted]);
  };
  const tools: Record<string, Tool> = {
    workflow_run: tool({
      description: "Runs a workflow and waits for it.",
      inputSchema: z.object({ script_path: z.string() }),
      execute: async ({ script_path }, options) => ({
        status: "completed",
        runId: `run-${script_path}`,
        result: await blockOn(script_path, options.abortSignal),
      }),
    }),
    workflow_resume: tool({
      inputSchema: z.object({ run_id: z.string() }),
      execute: async ({ run_id }, options) => ({
        status: "completed",
        runId: run_id,
        result: await blockOn(run_id, options.abortSignal),
      }),
    }),
    remember: tool({
      description: "Remembers a title.",
      inputSchema: z.object({ title: z.string() }),
      execute: ({ title }) => ({ success: true, title }),
    }),
  };
  const openWork = new BridgedOpenWork();
  const call = (
    workspaceId: string,
    name: string,
    input: Record<string, unknown>,
    signal = new AbortController().signal
  ) => {
    const bridgeCall: BridgeCall = {
      workspaceId,
      toolCallId: "bash-1",
      messageId: "msg-1",
      agentId: "exec",
      turnTools: () => tools,
      revoked: new AbortController().signal,
      processIds: new Set(),
      emitLive: () => undefined,
      resultTake: new BashCallResultTake(),
    };
    return BRIDGE_OPS.call({
      call: bridgeCall,
      input: { name, input },
      signal,
      sideLog: null,
      openWork,
      holders: new BridgedHolders(),
      stopping: () => false,
      notice: () => undefined,
    });
  };
  return {
    call,
    /** Resolves once the named stand-in runs: its call took its slots. */
    started: (name: string) => signalFor(started, name).promise,
    /**
     * What a call that the cap should refuse got: its error, or "started" when it ran its tool
     * (named `runs`) instead. A refusal comes before the tool runs, so one of the two settles.
     */
    refusalOf: (workspaceId: string, name: string, input: Record<string, unknown>, runs: string) =>
      Promise.race([
        call(workspaceId, name, input).then(
          () => "answered",
          (error: unknown) => error
        ),
        signalFor(started, runs).promise.then(() => "started"),
      ]),
    finish: (name: string) => signalFor(reports, name).resolve(`report ${name}`),
  };
}

describe("the open work of bridged calls", () => {
  test.each([true, false])(
    "workflow slots free on completion or abort (abort: %s)",
    async (abort) => {
      const { call, started, refusalOf, finish } = setup();
      const cli = new AbortController();
      const ids = Array.from({ length: BRIDGED_OPEN_WORK_MAX }, (_, i) => `${i}.js`);
      const runs = ids.map((script_path, i) =>
        call("ws-a", "workflow_run", { script_path }, i === 0 ? cli.signal : undefined)
      );
      await Promise.all(ids.map(started));
      const pastCap = () => refusalOf("ws-a", "workflow_resume", { run_id: "wfr_1" }, "wfr_1");
      expect(await pastCap()).toBeInstanceOf(BridgeRefusal);
      expect(await call("ws-a", "remember", { title: "hi" })).toMatchObject({ isError: false });
      const other = call("ws-b", "workflow_run", { script_path: "other.js" });
      await started("other.js");
      if (abort) cli.abort();
      else finish(ids[0]);
      expect(await runs[0]).toMatchObject({ isError: abort });
      const resumed = call("ws-a", "workflow_resume", { run_id: "wfr_2" });
      await started("wfr_2");
      expect(await pastCap()).toMatchObject({ status: 429 });
      for (const name of [...ids, "other.js", "wfr_2"]) finish(name);
      await Promise.all([...runs, resumed, other]);
    }
  );
});
