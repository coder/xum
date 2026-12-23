// Property tests (tear pbt under bun test): the backend readers of tool calls derive the same state
// from a bash-only chat (bash parts, the side log's records of their `xum tool` calls, and the bash
// result the bridge built, bashResultCalls.ts) as from the flat-mode chat of the same calls.
// Authority: the decision by Thomas Kosiewski (GitHub ThomasK33, 2026-12-11) that every consumer
// derives the same state from the bash-only run as from the flat-mode run of the same tool calls;
// bash-only design 9 (a bash result carries what its foreground calls returned: their media as
// attachments, a new_context request in ui_only) and 11 (the readers join the side log: the task
// receipt session_history finds, the loaded skills the next request keeps, a child's agent_report,
// the new-context request); bridgeCallLive.ts: each side-log append goes out as a `bridge-call`
// event of its workspace.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { MuxMessage } from "@/common/types/message";
import { BridgeCallEventSchema } from "@/common/orpc/schemas/stream";
import type { BridgeCallRecord, EndedBridgeCallRecord } from "@/common/types/stream";
import type { BashToolResult } from "@/common/types/tools";
import {
  bridgeCallsByBashCall,
  NO_BRIDGED_CALLS,
  type BridgedCallsByBashCall,
} from "@/common/utils/tools/bridgeCalls";
import {
  BASH_OUTPUT,
  callsOf,
  recordOf,
  sessionGen,
  sideLogOf,
  taskIdOf,
  transcriptOf,
  WORKSPACE_ID,
  type ParityBash,
  type ParitySession,
  type ParityTurn,
} from "@/common/utils/tools/bridgeCalls.tearFixtures";
import {
  findLatestAgentReportOutcomeInParts,
  reportPartsOf,
} from "@/node/services/agentReportParts";
import { extractLoadedSkillSnapshotsFromMessages } from "@/node/services/agentSkills/loadedSkillSnapshots";
import { hasUnconsumedNewContextRequest } from "@/node/services/contextWindowRollover";
import { bridgeCallLiveEvent } from "@/node/services/xumToolBridge/bridgeCallLive";
import { bridgedCallMedia, withResultCalls } from "./bashResultCalls";
import { createsTask } from "./session_history";

const SEED = 1;

/** The bash tool's result as the bridge completes it: what its foreground calls carry. */
function bashOnlyOutput(turn: ParityTurn, bash: ParityBash): BashToolResult {
  const taken = bash.foreground
    ? bash.calls.map((call) => {
        const record = recordOf(turn.messageId, bash.bashId, call) as EndedBridgeCallRecord;
        return { record, media: bridgedCallMedia(record) };
      })
    : [];
  return withResultCalls(BASH_OUTPUT, taken);
}

/** The media groups the stored results hold for the next request, per assistant row. */
function storedMediaOf(messages: readonly MuxMessage[]): string[][][] {
  const describe = (entry: unknown) => {
    const media = entry as { mediaType?: unknown; filename?: unknown; data?: unknown };
    return `${String(media.mediaType)}:${String(media.filename)}:${String(media.data).length}`;
  };
  return messages
    .filter((message) => message.role === "assistant")
    .map((message) => {
      // Flat: the media of the results of one bash call's step; bash-only: its bash result's.
      const groups: string[][] = [];
      let step: string[] = [];
      const close = () => {
        if (step.length > 0) groups.push(step);
        step = [];
      };
      for (const part of message.parts) {
        if (part.type !== "dynamic-tool" || part.state !== "output-available") continue;
        const output = part.output as { value?: unknown; attachments?: unknown } | null;
        if (part.toolName === "bash") {
          close();
          if (Array.isArray(output?.attachments)) groups.push(output.attachments.map(describe));
        } else if (Array.isArray(output?.value)) {
          step.push(
            ...(output.value as Array<{ type?: unknown }>)
              .filter((entry) => entry.type === "media")
              .map(describe)
          );
        }
      }
      close();
      return groups;
    });
}

/** What each backend reader derives from the chat rows the session has after a turn. */
async function consumersOf(
  session: ParitySession,
  messages: MuxMessage[],
  bridged: BridgedCallsByBashCall
) {
  const last = messages.findLast((message) => message.role === "assistant");
  const reportParts =
    last === undefined
      ? []
      : await reportPartsOf({ messageId: last.id, parts: last.parts }, () =>
          Promise.resolve(bridged)
        );
  const taskIds = callsOf(session).flatMap((call) =>
    call.tool === "task" ? [taskIdOf(Number(call.callId.slice("xumtool-".length)))] : []
  );
  return {
    createdTasks: taskIds.filter((taskId) =>
      messages.some((message) => createsTask(message, taskId, bridged))
    ),
    loadedSkills: extractLoadedSkillSnapshotsFromMessages(messages, bridged).map(
      (snapshot) => snapshot.name
    ),
    newContextRequested: hasUnconsumedNewContextRequest(messages),
    storedMedia: storedMediaOf(messages),
    agentReport: findLatestAgentReportOutcomeInParts(reportParts),
  };
}

propTest(
  "the backend readers derive the same state from a bash-only chat as from the flat one",
  { seed: SEED },
  property(sessionGen, async (session, cx) => {
    for (const call of callsOf(session)) cx.collect(call.tool);
    const flat = transcriptOf(session, "flat");
    const bashOnly = transcriptOf(session, "bashOnly", bashOnlyOutput);
    const bridged = bridgeCallsByBashCall(sideLogOf(session));
    // After each turn: the rows up to its assistant row, and the side log's records so far (a
    // later turn's records name rows these readers do not have yet).
    for (let turn = 1; turn <= session.turns.length; turn += 1) {
      const rows = 2 * turn;
      expect(
        await consumersOf(session, bashOnly.slice(0, rows), bridged),
        `the readers after turn ${turn - 1}`
      ).toEqual(await consumersOf(session, flat.slice(0, rows), NO_BRIDGED_CALLS));
    }
  })
);

propTest(
  "a bash result keeps what it was and adds only what its calls carry",
  { seed: SEED },
  property(sessionGen, gen.bool(), (session, withUiOnly, cx) => {
    const notify = { notifiedVia: "browser" as const, workspaceId: WORKSPACE_ID };
    const base: BashToolResult = {
      ...BASH_OUTPUT,
      ...(withUiOnly ? { ui_only: { notify } } : {}),
    };
    for (const turn of session.turns) {
      for (const bash of turn.bashes) {
        const records = bash.calls.map(
          (call) => recordOf(turn.messageId, bash.bashId, call) as EndedBridgeCallRecord
        );
        const media = records.flatMap((record) => bridgedCallMedia(record));
        const newContext = bash.calls.some((call) => call.tool === "new_context" && call.ok);
        cx.collect(newContext ? "new_context" : media.length > 0 ? "media" : "plain");
        const result = withResultCalls(
          base,
          records.map((record) => ({ record, media: bridgedCallMedia(record) }))
        );
        expect(result as unknown, `the result of ${bash.bashId}`).toEqual({
          ...base,
          ...(media.length > 0 ? { attachments: media } : {}),
          ...(newContext
            ? { ui_only: { ...(withUiOnly ? { notify } : {}), new_context: { requested: true } } }
            : {}),
        });
        // A call the result does not take (`--no-attach`) gives none of its media.
        expect(
          (
            withResultCalls(
              base,
              records.map((record) => ({ record, media: [] }))
            ) as { attachments?: unknown }
          ).attachments,
          `the result of ${bash.bashId} without its calls' media`
        ).toBeUndefined();
      }
    }
  })
);

propTest(
  "every side-log append goes out as its workspace's bridge-call event, the record unchanged",
  { seed: SEED },
  property(sessionGen, gen.bool(), (session, ended) => {
    const records: BridgeCallRecord[] = sideLogOf(session).map((record) =>
      ended ? record : { ...record, result: null }
    );
    for (const record of records) {
      const event = bridgeCallLiveEvent(WORKSPACE_ID, record);
      expect(BridgeCallEventSchema.parse(event), `the event of ${record.callId}`).toEqual({
        type: "bridge-call",
        workspaceId: WORKSPACE_ID,
        call: record,
      });
      expect(event.replay, `the live event of ${record.callId} is no replay`).toBeUndefined();
    }
  })
);
