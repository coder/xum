/**
 * The cap on the work bridged calls keep open per caller workspace (bridgedOpenWork.ts), through
 * the bridge's `call` operation. The stand-ins wait for their report or their call's abort, the
 * signal the bridge fires when the CLI process dies or its token is revoked.
 */
import { describe, expect, test } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import { BridgedHolders } from "./bridgedHolders";
import { BRIDGED_OPEN_WORK_MAX, BridgedOpenWork } from "./bridgedOpenWork";
import { BashCallResultTake, type BridgeCall } from "./tokenRegistry";
import { BRIDGE_OPS, BridgeRefusal } from "./xumToolBridgeService";

const HALF = BRIDGED_OPEN_WORK_MAX / 2;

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
    task: tool({
      description: "Spawns sub-agents and waits for their reports.",
      inputSchema: z.object({ prompt: z.string(), n: z.number().nullish() }),
      execute: async ({ prompt }, options) => ({
        status: "completed",
        taskId: `task-${prompt}`,
        reportMarkdown: await blockOn(prompt, options.abortSignal),
      }),
    }),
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
  test("a call past the cap is refused before it starts anything, in its workspace only", async () => {
    const { call, started, refusalOf, finish } = setup();
    const first = call("ws-a", "task", { prompt: "a", n: BRIDGED_OPEN_WORK_MAX - 1 });
    // Without `n`, a task starts one child: the cap is full.
    const second = call("ws-a", "task", { prompt: "b" });
    await Promise.all([started("a"), started("b")]);

    const refused = await refusalOf("ws-a", "workflow_run", { script_path: "c.js" }, "c.js");
    expect(refused).toBeInstanceOf(BridgeRefusal);
    expect(refused).toMatchObject({ status: 429 });
    expect((refused as BridgeRefusal).message).toContain(
      `at most ${BRIDGED_OPEN_WORK_MAX} children`
    );

    expect(await refusalOf("ws-a", "workflow_resume", { run_id: "wfr_1" }, "wfr_1")).toMatchObject({
      status: 429,
    });

    // A call that starts nothing, and another workspace's calls, hold none of these slots.
    expect(await call("ws-a", "remember", { title: "hi" })).toMatchObject({ isError: false });
    const other = call("ws-b", "task", { prompt: "d", n: BRIDGED_OPEN_WORK_MAX });
    await started("d");

    for (const name of ["a", "b", "d"]) finish(name);
    await Promise.all([first, second, other]);
  });

  test("a call frees its slots when it settles, and only its own", async () => {
    const { call, started, refusalOf, finish } = setup();
    const first = call("ws-a", "task", { prompt: "a", n: HALF });
    const second = call("ws-a", "workflow_run", { script_path: "b.js" });
    const third = call("ws-a", "task", { prompt: "c", n: HALF - 1 });
    await Promise.all([started("a"), started("b.js"), started("c")]);
    expect(await refusalOf("ws-a", "task", { prompt: "d" }, "d")).toBeInstanceOf(BridgeRefusal);

    finish("a");
    await first;
    const fourth = call("ws-a", "task", { prompt: "d", n: HALF });
    await started("d");
    // The workflow run and the third call still hold theirs.
    expect(await refusalOf("ws-a", "task", { prompt: "e" }, "e")).toBeInstanceOf(BridgeRefusal);

    for (const name of ["b.js", "c", "d"]) finish(name);
    await Promise.all([second, third, fourth]);
  });

  test("a call frees its slots when it aborts", async () => {
    const { call, started, refusalOf, finish } = setup();
    const cli = new AbortController();
    const first = call("ws-a", "task", { prompt: "a", n: BRIDGED_OPEN_WORK_MAX }, cli.signal);
    await started("a");
    expect(await refusalOf("ws-a", "task", { prompt: "b" }, "b")).toBeInstanceOf(BridgeRefusal);

    cli.abort();
    expect(await first).toMatchObject({ isError: true });
    const second = call("ws-a", "task", { prompt: "b", n: BRIDGED_OPEN_WORK_MAX });
    await started("b");

    finish("b");
    expect(await second).toMatchObject({ isError: false });
  });
});
