// Property tests (tear pbt under bun test) for the join of a bash call's side-log records to the
// readers of tool calls (bridgeCalls.ts). Authority: the decision by Thomas Kosiewski (GitHub
// ThomasK33, 2026-12-11) that every consumer derives the same state from a bash-only run as from
// the flat-mode run of the same tool calls, and bash-only design 11 (the consumers read bridged
// calls from the side log, live and on reload); bridgeCalls.ts's docs: a bridged call is a nested
// call with "the input and result the tool's own row would hold", "in side-log order", the side
// log "keeps ui_only apart from the output; a tool row keeps it inside", a live record applies
// "the first record of a call's end" only, and a bash result asks for a new context window when
// its ui_only says its own new_context call succeeded.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import type { BridgeCallRecord } from "@/common/types/stream";
import {
  bashResultRequestsNewContext,
  bridgeCallAsNestedCall,
  bridgeCallsByBashCall,
  bridgedCallsOfPart,
  liveBridgeCallResult,
  partsWithBridgedCalls,
} from "./bridgeCalls";
import {
  BASH_OUTPUT,
  bashInputOf,
  flatPartsOf,
  recordOf,
  sessionGen,
  toolPart,
  type ParityCall,
  type ParitySession,
} from "./bridgeCalls.tearFixtures";

const SEED = 1;
// A part that is no bash call: it made no bridged call, whatever the side log holds.
const OTHER_PART = toolPart("c", "file_read", { path: "a.txt" }, { success: true, content: "x" });

/** The row flat mode stores for a call: its input, and its result once it ended. */
function flatRow(call: ParityCall, ended: boolean): NestedToolCall {
  return {
    toolCallId: call.callId,
    toolName: call.tool,
    input: call.input,
    timestamp: call.ts,
    state: ended ? "output-available" : "input-available",
    ...(ended ? { output: call.output } : {}),
  };
}

interface Drawn {
  session: ParitySession;
  /** The side log: every bash call's records in its own order, interleaved across bash calls. */
  log: BridgeCallRecord[];
  running: ReadonlySet<string>;
}

const drawnGen = gen
  .tuple(
    sessionGen,
    gen.array(gen.int({ min: 0, max: 3 }), { maxLength: 12 }),
    gen.array(gen.bool(0.2), { minLength: 12, maxLength: 12 })
  )
  .map(([session, picks, runningDraws]): Drawn => {
    const queues = session.turns.flatMap((turn) =>
      turn.bashes.map((bash) => bash.calls.map((call) => ({ turn, bash, call })))
    );
    const ordered = queues.flat();
    const running = new Set(
      ordered.filter((_, index) => runningDraws[index]).map(({ call }) => call.callId)
    );
    const log: BridgeCallRecord[] = [];
    const take = (queue: (typeof queues)[number]) => {
      const next = queue.shift();
      if (next !== undefined) {
        log.push(
          recordOf(next.turn.messageId, next.bash.bashId, next.call, !running.has(next.call.callId))
        );
      }
    };
    for (const pick of picks) take(queues[pick % queues.length]);
    // Bounded: each queue holds at most three calls.
    for (const queue of queues) for (let i = 0; i < 4; i += 1) take(queue);
    return { session, log, running };
  });

propTest(
  "each bash call joins its own side-log records as the rows flat mode stores, in order",
  { seed: SEED },
  property(drawnGen, ({ session, log, running }, cx) => {
    cx.collect(running.size > 0 ? "a call still runs" : "every call ended");
    const byBashCall = bridgeCallsByBashCall(log);
    for (const turn of session.turns) {
      for (const bash of turn.bashes) {
        expect(
          bridgedCallsOfPart(byBashCall, turn.messageId, { toolCallId: bash.bashId }),
          `bridged calls of ${turn.messageId}/${bash.bashId}`
        ).toEqual(bash.calls.map((call) => flatRow(call, !running.has(call.callId))));
      }
      expect(
        bridgedCallsOfPart(byBashCall, turn.messageId, { toolCallId: OTHER_PART.toolCallId }),
        "a part that is no bash call joins nothing"
      ).toEqual([]);
      // A turn's parts in transcript order, each bash call followed by its calls' tool parts:
      // what a reader that scans a turn's tool calls (a child's agent_report) reads in flat mode.
      const bashOnlyParts = [
        OTHER_PART,
        ...turn.bashes.map((bash) => toolPart(bash.bashId, "bash", bashInputOf(bash), BASH_OUTPUT)),
        { type: "text", text: `Done with turn ${turn.messageId}.` },
      ];
      const flatParts = flatPartsOf(turn).map((part) => {
        const call = turn.bashes
          .flatMap((bash) => bash.calls)
          .find((candidate) => candidate.callId === (part as { toolCallId?: string }).toolCallId);
        return call === undefined
          ? part
          : { type: "dynamic-tool", ...flatRow(call, !running.has(call.callId)) };
      });
      expect(
        partsWithBridgedCalls(turn.messageId, bashOnlyParts, byBashCall),
        `parts of ${turn.messageId} with their bridged calls`
      ).toEqual([OTHER_PART, ...flatParts]);
    }
  })
);

const recordGen = gen.tuple(sessionGen, gen.bool()).map(([session, ended]) => {
  const turn = session.turns[0];
  const bash = turn.bashes.find((candidate) => candidate.calls.length > 0);
  return bash === undefined ? null : recordOf(turn.messageId, bash.bashId, bash.calls[0], ended);
});

propTest(
  "a live record applies its result only at the first arrival of the call's end",
  { seed: SEED },
  property(recordGen, gen.bool(), gen.bool(), (record, replayed, hadResult, cx) => {
    cx.assume(record !== null);
    if (record === null) return;
    const applies = !replayed && !hadResult && record.result !== null;
    cx.collect(applies ? "applies" : "skipped");
    expect(
      liveBridgeCallResult(record, replayed, hadResult),
      `replayed ${replayed}, had a result ${hadResult}, ended ${record.result !== null}`
    ).toEqual(applies ? bridgeCallAsNestedCall(record) : null);
  })
);

propTest(
  "a result that is no object keeps the side log's ui_only out of the row",
  { seed: SEED },
  property(
    gen.constantFrom<unknown>(["a", "b"], "text", 3, null, true),
    gen.constantFrom<unknown>({ notify: { notifiedVia: "browser" } }, { new_context: {} }),
    (output, uiOnly) => {
      const record = {
        ...recordOf("a", "-b", {
          callId: "xumtool-x",
          tool: "notify",
          input: {},
          output: {},
          ok: true,
          ts: 5,
        }),
      };
      record.result = { output, ui_only: uiOnly, ok: true, ts: 6 };
      expect(bridgeCallAsNestedCall(record).output, "the row's output").toEqual(output);
    }
  )
);

// bridgeCalls.ts: a bash result asks for a new window when its ui_only.new_context says requested.
const NEW_CONTEXT_CASES: ReadonlyArray<readonly [unknown, boolean]> = [
  [{ ...BASH_OUTPUT, ui_only: { new_context: { requested: true } } }, true],
  [
    {
      ...BASH_OUTPUT,
      ui_only: {
        notify: { notifiedVia: "browser", workspaceId: "w" },
        new_context: { requested: true },
      },
    },
    true,
  ],
  [{ ...BASH_OUTPUT, ui_only: { new_context: { requested: false } } }, false],
  [{ ...BASH_OUTPUT, ui_only: { new_context: {} } }, false],
  [{ ...BASH_OUTPUT, ui_only: { notify: { notifiedVia: "browser", workspaceId: "w" } } }, false],
  [{ ...BASH_OUTPUT, ui_only: {} }, false],
  [BASH_OUTPUT, false],
  [null, false],
  ["requested", false],
];

propTest(
  "a bash result asks for a new context window only when its own new_context call did",
  { seed: SEED },
  property(gen.int({ min: 0, max: NEW_CONTEXT_CASES.length - 1 }), (index) => {
    const [output, requested] = NEW_CONTEXT_CASES[index];
    expect(bashResultRequestsNewContext(output), `case ${index}`).toBe(requested);
  })
);
