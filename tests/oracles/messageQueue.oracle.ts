/**
 * This oracle owns the workspace message queue's promise that every queued send dispatches once,
 * in order, with its own metadata, options and callbacks, and that Stop gives back what the drain
 * would send. It owns `MessageQueue`'s add, addOnce, dequeueNext, reorders, removals and restore
 * reads in `src/node/services/messageQueue.ts`, with their private helpers.
 *
 * ```ts
 * q.add("<t0>", plain); q.add("<t1>", plain) // → one dispatch "<t0>\n<t1>": first metadata, both reviews, latest options
 * q.add(prompt, compact); q.add("<t1>", plain) // → the compaction alone with its own options, then "<t1>" as its own turn
 * q.add("<t0>", oneShot); q.getInputForRestore() // → text "/opus+high <t0>"
 * q.add(m, o, { sendIdentities: S }); q.add(m, o, { sendIdentities: S }) // → false: no second copy
 * q.getRestorableManualSends()[k] // → dispatch k as dequeueNext sends it, without the queue boundary
 * q.removeByDedupeKeyPrefix("p0:") // → the keyed sends' whole entries, nothing else
 * ```
 *
 * Plain sends batch, so why does a send typed behind a queued `/compact` dispatch alone? A batch
 * keeps its first send's metadata and its latest send's options. Batched behind the compaction,
 * the typed send would run the summarization as `exec` with tools on, on the typed send's model,
 * under a row that shows only `/compact`, and the typed text would never run as a turn. The same
 * pairing would run a model one-shot on another send's model, show its command for both texts, or
 * drop a question answer and leave its question open.
 *
 * Three parts make the behavior. The entry is one dispatch: a plain send joins the newest entry
 * when that entry is open and has the same author (user or backend). The seal: a turn-bound send
 * (display metadata, a workspace-turn correlation, a callback or probe, goal or task provenance,
 * pre-turn rows, an opt-out, a dedupe key, send ids that overlap queued ones) starts an entry that
 * no later send joins. The restore: Stop gives back the user's manual entries as authored text,
 * attachments and review notes, a command send as its typed command, and holds each entry's send.
 *
 * "Every send once": for every history, the texts and attachments of the accepted sends reach the
 * dispatches exactly once, minus what an explicit removal took out; user sends keep their order,
 * and backend sends keep FIFO order except where Send now, the card's boundary toggle or a promoted
 * tool-end report moves them (a promotion never passes a user entry). "Turn-bound sends own their
 * turn": each turn-bound send's metadata, callbacks and correlation reach exactly one dispatch that
 * holds only its own text and attachments, and a continuation a reorder puts behind an unrelated
 * entry loses its correlation. "A batch carries every send": a batch dispatches the joined texts,
 * every file, the first metadata with every later review, the latest options, and tool-end if any
 * send asked for it. "The transcript shows what was sent": the bubble built from each dispatch's row
 * shows every text the user typed in it, and only a row with no typed text is hidden. "A queued
 * compact runs as a compaction": its dispatch carries only its own text, options (agent `compact`,
 * tools off, its model and output cap) and metadata. "Stop gives back what dispatch would send":
 * each held send equals its entry's dispatch, and the composer restore holds every typed text,
 * file and review of the user's manual entries once and in order. "A send id queues once": an add
 * whose ids are all queued under the same digests returns false; any other add sharing an id
 * dispatches alone. "Removal takes only its own": what remains dispatches as the model predicts for
 * the remaining sends. "No throw": no call throws, and an empty dequeue returns `{ message: "" }`.
 * "An entry keeps its identity": a dispatch carries the id its entry had while queued, and no two
 * dispatches share one. "A partial correlation is no turn": workspace-turn metadata without all
 * three string ids batches as plain metadata, and removeWorkspaceTurn never takes it.
 * The authorities are the class docblock, the seal list and decisions by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-06: a send behind a queued /compact is its follow-up and runs as its own
 * turn; one-shots, workflow results and question answers seal like agent skills; Stop gives back a
 * one-shot as its typed command; and a dedupe key seals its send, so prefix removal takes entries.
 * The oracle program lead decided the last two laws under delegation from him, 2026-12-07.
 *
 * The model is the list of accepted sends, grouped into entries by the docblock's rule, reading
 * only a table of send kinds (author, turn-bound, restores its command, what its bubble must show)
 * that builds each send as its producer does. It predicts each dispatch, restore and removal
 * result from the groups. Histories hold up to eight adds, dequeues, restores, reorders and
 * removals; constructed histories put each turn-bound kind between plain sends, each send kind
 * behind a /compact, both one-shot orders, re-sent ids, promotions past every predecessor kind
 * and continuations overtaken by each reorder, and each partial correlation. The driver tags
 * every callback with its send's token, so a dispatch records which send's hooks it carries,
 * passes no internal options for a send that has none, and builds each bubble with the transcript
 * renderer.
 *
 * Limits: withdrawn entries, task-attempt tokens and compaction admission captures are not
 * generated, so their dispatch-time folding is not judged here; goal timing (`enqueuedAtMs`),
 * the queued-card projections, `getTaskStaleManualSends` and hook-rewritten text are out of scope.
 * The renderer is read, not owned.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Verdict } from "@tanstack/oracles";
import type { FilePart, SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessage } from "@/common/types/message";
import { GOAL_CONTINUATION_KIND } from "@/constants/goals";
import { buildDisplayedMessagesForMessage } from "@/browser/utils/messages/displayedMessageBuilder";
import { MessageQueue } from "@/node/services/messageQueue";

// ---------------------------------------------------------------------------------------------
// Authorities. The class docblock and the seal list are messageQueue.ts's own statements of the
// queue's rules; the decisions settle what the docblock left to "long-standing behavior".
// ---------------------------------------------------------------------------------------------

const DECIDED = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const D1 = `${DECIDED}: a send typed behind a queued /compact is the compaction's follow-up and runs as its own turn after the compaction, so the compaction dispatch carries only its own text, options and metadata.`;
const D2 = `${DECIDED}: a send with display metadata (a model one-shot, a browser workflow result, a question answer) starts and seals its own entry, like an agent skill.`;
const D3 = `${DECIDED}: Stop gives back a queued one-shot as its typed command ("/opus+high <t0>"), as it gives back an agent skill's rawCommand.`;
const D4 = `${DECIDED}: a dedupe key that prefix removal could match is sealed, so no entry mixes keyed and unkeyed sends.`;
const DELEGATED =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const DOCBLOCK =
  'messageQueue.ts MessageQueue docblock: "FIFO queue of messages sent during active streaming"; plain messages "batch into the newest open entry (texts joined, file parts accumulated, first muxMetadata preserved, latest options win)"; special sends "each start their own entry"; "User-authored and background/agent-initiated messages never share an entry".';
const SEAL_LIST =
  'messageQueue.ts addInternal\'s seal list (incomingIsSealed) and QueueEntry: special sends start their own entry "so their metadata/callbacks stay attached to exactly one dispatch".';

// ---------------------------------------------------------------------------------------------
// Send kinds. Each kind builds one send the way its real producer does (the producer in the
// comment), so a history queues what the app queues. The model reads only the kind's columns:
// who authored it, whether it owns its turn, what Stop gives back for it, and what its bubble
// must show. It never branches on a kind's name.
// ---------------------------------------------------------------------------------------------

type Mode = "tool-end" | "turn-end";
type Author = "user" | "backend";
/** A callback, signal, probe or shared state a send hands the queue; the driver tags each with the send's token. */
type Hook =
  | "onAccepted"
  | "onAcceptedPreStreamFailure"
  | "onCanceled"
  | "cancelSignal"
  | "cancelState"
  | "admissionStale";
/** The hooks that seal: a callback or a cancel signal (incomingHasAcceptedCallbacks) and a staleness probe. */
const SEALING_HOOKS: ReadonlySet<Hook> = new Set([
  "onAccepted",
  "onAcceptedPreStreamFailure",
  "onCanceled",
  "cancelSignal",
  "admissionStale",
]);
/** The hooks a reorder that strips a continuation's correlation drops with it (revalidateWorkspaceTurnCorrelations). */
const CORRELATION_HOOKS: ReadonlySet<Hook> = new Set(["onCanceled", "onAcceptedPreStreamFailure"]);
/** The hooks a removal hands back to the caller (QueueClearCallbacks). */
const CLEAR_HOOKS: readonly Hook[] = ["onCanceled", "onAcceptedPreStreamFailure"];

type Meta = Record<string, unknown>;
interface SendIdentity {
  id: string;
  digest: string;
  unpublished?: true;
}
/** Everything one add passes, as data: the driver makes the hooks and the pre-turn rows. */
interface Send {
  /** The add's position in the history; its token is `<t${index}>`. */
  index: number;
  token: string;
  kind: number;
  message: string;
  options?: Record<string, unknown> & {
    muxMetadata?: Meta;
    fileParts?: FilePart[];
    authoredText?: string;
    queueDispatchMode?: Mode;
    goalInterventionPolicy?: "steer" | "pause";
  };
  internal: {
    acceptanceOrigin?: "manual" | "automatic";
    synthetic?: true;
    agentInitiated?: true;
    sealed?: true;
    goalKind?: typeof GOAL_CONTINUATION_KIND;
    goalId?: string;
    taskTurnKind?: "required_report";
    skipOnSendCompaction?: true;
    skipPromptHooks?: true;
    workspaceTurnContinuation?: true;
    promoteAheadOfHiddenTurnEnd?: true;
    sendIdentities?: SendIdentity[];
    /** Ids of the pre-turn rows the driver builds. */
    preTurnMessages?: string[];
  };
  hooks: Hook[];
  /** Set when the add goes through addOnce. */
  dedupeKey?: string;
}

interface Kind {
  name: string;
  author: Author;
  /** Starts and seals its own entry: the seal list, D1 and D2. */
  turnBound: boolean;
  /** Alone in its entry, Stop gives back its metadata's rawCommand instead of its text (agent skill, /compact, D3). */
  restoresCommand: boolean;
  /** What its transcript bubble must show: the texts the user typed for it. */
  typed: (index: number) => string[];
  /** Its own send ids: a composer send carries one (sendIds.ts), a held batch re-sent as one message several. */
  ownIds: number;
  build: (index: number, slot: number) => Pick<Send, "message" | "options" | "internal" | "hooks">;
}

const BASE = { model: "anthropic:claude-sonnet-4-5", agentId: "exec", thinkingLevel: "medium" };
const ONE_SHOT_MODEL = "anthropic:claude-opus-4-1";
const COMPACT_MODEL = "anthropic:claude-haiku-4-5";
const tokenOf = (index: number): string => `<t${index}>`;
const fileOf = (name: string): FilePart => ({
  url: `data:image/png;base64,${name}`,
  mediaType: "image/png",
  filename: `${name}.png`,
});
const reviewOf = (name: string) => ({
  filePath: `src/${name}.ts`,
  lineRange: "+1",
  selectedCode: "x",
  userNote: `note ${name}`,
});
const MANUAL = { acceptanceOrigin: "manual" } as const;
const HIDDEN = { acceptanceOrigin: "automatic", synthetic: true, agentInitiated: true } as const;
/** prepareMessagePayload.ts: every composer send carries normal metadata with its requested model. */
const normalMeta = (extra: Meta = {}): Meta => ({
  type: "normal",
  requestedModel: BASE.model,
  ...extra,
});
const composer = (
  message: string,
  meta: Meta,
  extra: Record<string, unknown> = {}
): Pick<Send, "message" | "options" | "internal" | "hooks"> => ({
  message,
  options: { ...BASE, ...extra, muxMetadata: meta },
  internal: { ...MANUAL },
  hooks: [],
});
const backend = (
  message: string,
  extra: Record<string, unknown> | undefined,
  internal: Send["internal"] = {},
  hooks: Hook[] = []
): Pick<Send, "message" | "options" | "internal" | "hooks"> => ({
  message,
  options: extra === undefined ? undefined : { ...BASE, ...extra },
  internal: { ...HIDDEN, ...internal },
  hooks,
});
/**
 * The correlation of a workspace turn launched through task(kind="workspace") (WorkspaceTurnMetadata).
 * The slot varies each id on its own, so two correlations can differ in exactly one of them, and
 * slot 2 has an empty handle.
 */
const turnMeta = (slot: number, extra: Meta = {}): Meta => ({
  type: "workspace-turn-task",
  taskHandleId: ["h0", "h1", ""][slot % 3],
  ownerWorkspaceId: `owner${Math.floor(slot / 4) % 2}`,
  turnId: `turn-${Math.floor(slot / 2) % 2}`,
  ...extra,
});
const CORRELATION_IDS = ["taskHandleId", "ownerWorkspaceId", "turnId"] as const;
/**
 * Workspace-turn metadata that is no correlation (L11), as persisted state can bring it back:
 * slots 0-2 lack one id, slots 3-5 hold one as a number, slot 6 is the type tag alone.
 */
function partialTurnMeta(slot: number): Meta {
  const variant = slot % 7;
  if (variant === 6) return { type: "workspace-turn-task" };
  const field = CORRELATION_IDS[variant % 3];
  const ids: Meta = { taskHandleId: "h0", ownerWorkspaceId: "owner0", turnId: "turn-0" };
  if (variant < 3) delete ids[field];
  else ids[field] = 7;
  return { type: "workspace-turn-task", ...ids };
}
/** A valid peer attribution (agentMessageEnvelope.ts getValidAgentPeerTriggerMeta). */
const PEER_TRIGGER = { fromWorkspaceId: "peer-workspace", relationship: "sibling" } as const;
/** compactionOptions.ts and chatCommands.ts prepareCompactionMessage: a /compact's own send. */
function compaction(index: number, followUp: boolean) {
  const followText = `<f${index}>`;
  const parsed = {
    model: COMPACT_MODEL,
    maxOutputTokens: 2000,
    ...(followUp
      ? {
          followUpContent: {
            text: followText,
            fileParts: [fileOf(`follow${index}`)],
            reviews: [reviewOf(`follow${index}`)],
          },
        }
      : {}),
  };
  return composer(
    `Summarize the conversation so far ${tokenOf(index)}.`,
    {
      type: "compaction-request",
      rawCommand: followUp ? `/compact\n${followText}` : "/compact",
      commandPrefix: "/compact",
      parsed,
      requestedModel: COMPACT_MODEL,
    },
    {
      model: COMPACT_MODEL,
      agentId: "compact",
      skipAiSettingsPersistence: true,
      maxOutputTokens: 2000,
      toolPolicy: [{ regex_match: ".*", action: "disable" }],
    }
  );
}
const typedToken = (index: number): string[] => [tokenOf(index)];
const typedNothing = (): string[] => [];

const KINDS: readonly Kind[] = [
  // Composer sends (prepareMessagePayload.ts).
  {
    name: "plain",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) => composer(tokenOf(i), normalMeta()),
  },
  {
    name: "with a file",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) => composer(tokenOf(i), normalMeta(), { fileParts: [fileOf(`f${i}`)] }),
  },
  {
    name: "file only",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 1,
    build: (i) => composer("", normalMeta(), { fileParts: [fileOf(`f${i}`)] }),
  },
  // prepareUserMessageForSend formats the reviews into the message; authoredText keeps the typed text.
  {
    name: "with a review",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(`<review r${i}>\n\n${tokenOf(i)}`, normalMeta({ reviews: [reviewOf(`r${i}`)] }), {
        authoredText: tokenOf(i),
      }),
  },
  // Whitespace and no file: nothing to send ("Reject if both text and file parts are empty").
  {
    name: "blank",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 1,
    build: () => composer("   ", normalMeta(), { model: "anthropic:blank-model" }),
  },
  // A caller that passes no options at all (the queue API allows it).
  {
    name: "bare",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 0,
    build: (i) => ({ message: tokenOf(i), options: undefined, internal: {}, hooks: [] }),
  },
  {
    name: "goal pause",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) => composer(tokenOf(i), normalMeta(), { goalInterventionPolicy: "pause" }),
  },
  {
    name: "goal steer",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(tokenOf(i), normalMeta(), { goalInterventionPolicy: "steer", thinkingLevel: "low" }),
  },
  // A user-authored send whose turn is accepted automatically (not synthetic, not agent-initiated).
  {
    name: "automatic user",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 0,
    build: (i) => ({
      ...composer(tokenOf(i), normalMeta()),
      internal: { acceptanceOrigin: "automatic" },
    }),
  },
  // prepareMessagePayload.ts: "/opus+high <t>" pins model and thinking for this send.
  {
    name: "model one-shot",
    author: "user",
    turnBound: true,
    restoresCommand: true,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(
        tokenOf(i),
        normalMeta({
          requestedModel: ONE_SHOT_MODEL,
          rawCommand: `/opus+high ${tokenOf(i)}`,
          commandPrefix: "/opus+high",
        }),
        {
          model: ONE_SHOT_MODEL,
          thinkingLevel: "high",
          skipAiSettingsPersistence: true,
          autoModelRouting: false,
          autoThinkingLevel: false,
        }
      ),
  },
  // useNonBlockingQuestionAnswers.ts: the answer to a non-blocking ask_user_question.
  {
    name: "question answer",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(tokenOf(i), {
        type: "normal",
        askUserQuestionAnswer: { toolCallId: `call-${i}`, answers: { "Q?": "yes" } },
      }),
  },
  // chatCommands.ts: the browser sends a workflow's result; the transcript hides its row.
  {
    name: "workflow result",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 1,
    build: (i) =>
      composer(tokenOf(i), {
        type: "workflow-result",
        rawCommand: `/wf${i}`,
        commandPrefix: `/wf${i}`,
        runId: `run-${i}`,
        requestedModel: BASE.model,
      }),
  },
  {
    name: "/compact",
    author: "user",
    turnBound: true,
    restoresCommand: true,
    typed: () => ["/compact"],
    ownIds: 1,
    build: (i) => compaction(i, false),
  },
  {
    name: "/compact with a follow-up",
    author: "user",
    turnBound: true,
    restoresCommand: true,
    typed: (i) => ["/compact", `<f${i}>`],
    ownIds: 1,
    build: (i) => compaction(i, true),
  },
  {
    name: "agent skill",
    author: "user",
    turnBound: true,
    restoresCommand: true,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(tokenOf(i), {
        type: "agent-skill",
        rawCommand: `/sk ${tokenOf(i)}`,
        skillName: "sk",
        scope: "project",
        arguments: tokenOf(i),
      }),
  },
  {
    name: "MCP prompt",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(
        tokenOf(i),
        normalMeta({ mcpPromptRefs: [{ commandKey: `mcp${i}`, source: "slash" }] })
      ),
  },
  {
    name: "inline skill",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(
        tokenOf(i),
        normalMeta({ agentSkillRefs: [{ skillName: `sk${i}`, scope: "project" }] })
      ),
  },
  {
    name: "plan review",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) =>
      composer(tokenOf(i), { type: "plan-review", kind: "feedback", recordId: `rec-${i}` }),
  },
  {
    name: "ACP prompt",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) => composer(tokenOf(i), normalMeta(), { acpPromptId: `acp-${i}` }),
  },
  // workspaceService.ts resendsHeldInput: a held batch re-sent as one message keeps its ids together.
  {
    name: "held re-send",
    author: "user",
    turnBound: true,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 2,
    build: (i) => ({
      ...composer(tokenOf(i), normalMeta()),
      internal: { ...MANUAL, sealed: true },
    }),
  },
  // Backend sends: synthetic, agent-initiated, accepted automatically.
  {
    name: "hidden",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}),
  },
  {
    name: "hidden with metadata",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) =>
      backend(tokenOf(i), {
        muxMetadata: { type: "normal", displayStatus: `s${i}` },
        model: "anthropic:hidden-model",
      }),
  },
  {
    name: "hidden without options",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), undefined),
  },
  // bashMonitorService.ts: a monitor wake carries its acceptance callback and cancel signal.
  {
    name: "bash wake",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) =>
      backend(
        tokenOf(i),
        {
          muxMetadata: {
            type: "bash-monitor-wake",
            records: [{ kind: "match", displayName: `p${i}`, filter: "x", filterExclude: false }],
          },
        },
        {},
        ["onAccepted", "cancelSignal", "cancelState"]
      ),
  },
  {
    name: "acceptance callback",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, {}, ["onAccepted"]),
  },
  {
    name: "cancel callback",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, {}, ["onCanceled"]),
  },
  {
    name: "pre-stream failure callback",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, {}, ["onAcceptedPreStreamFailure"]),
  },
  {
    name: "cancel signal",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, {}, ["cancelSignal"]),
  },
  // taskService.ts: a workspace turn's prompt and the reports that continue it.
  {
    name: "workspace turn",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i, slot) => backend(tokenOf(i), { muxMetadata: turnMeta(slot) }, {}, ["onCanceled"]),
  },
  {
    name: "workspace turn continuation",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i, slot) =>
      backend(tokenOf(i), { muxMetadata: turnMeta(slot) }, { workspaceTurnContinuation: true }, [
        "onCanceled",
        "onAcceptedPreStreamFailure",
      ]),
  },
  {
    name: "peer continuation",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i, slot) =>
      backend(
        tokenOf(i),
        { muxMetadata: turnMeta(slot, { agentPeerMessageTrigger: PEER_TRIGGER }) },
        { workspaceTurnContinuation: true },
        ["onCanceled"]
      ),
  },
  {
    name: "goal continuation",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) =>
      backend(tokenOf(i), {}, { goalKind: GOAL_CONTINUATION_KIND, goalId: `goal-${i}` }),
  },
  {
    name: "task turn",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, { taskTurnKind: "required_report" }),
  },
  {
    name: "family message",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, { preTurnMessages: [`pre-${i}`] }),
  },
  {
    name: "peer message",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) =>
      backend(tokenOf(i), { muxMetadata: { type: "agent-peer-message", ...PEER_TRIGGER } }, {}, [
        "admissionStale",
      ]),
  },
  {
    name: "no on-send compaction",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, { skipOnSendCompaction: true }),
  },
  {
    name: "Stop continuation",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, { skipPromptHooks: true }),
  },
  // prepareUserMessageForSend with review notes and no typed text: the message is the notes alone.
  {
    name: "review only",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 1,
    build: (i) =>
      composer(`<review ${tokenOf(i)}>`, normalMeta({ reviews: [reviewOf(`r${i}`)] }), {
        authoredText: "",
      }),
  },
  {
    name: "blank with an empty file list",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 1,
    build: () => composer("  ", normalMeta(), { fileParts: [] }),
  },
  {
    name: "empty refs",
    author: "user",
    turnBound: false,
    restoresCommand: false,
    typed: typedToken,
    ownIds: 1,
    build: (i) => composer(tokenOf(i), normalMeta({ mcpPromptRefs: [], agentSkillRefs: [] })),
  },
  {
    name: "synthetic only",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => ({
      ...backend(tokenOf(i), {}),
      internal: { acceptanceOrigin: "automatic", synthetic: true },
    }),
  },
  {
    name: "agent-initiated only",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => ({
      ...backend(tokenOf(i), {}),
      internal: { acceptanceOrigin: "automatic", agentInitiated: true },
    }),
  },
  // sendQueuedMessages shares a dispatch outcome; it does not seal (the latest add's wins).
  {
    name: "cancel state only",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, {}, ["cancelState"]),
  },
  {
    name: "workspace turn without callbacks",
    author: "backend",
    turnBound: true,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i, slot) => backend(tokenOf(i), { muxMetadata: turnMeta(slot) }),
  },
  {
    name: "empty pre-turn rows",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i) => backend(tokenOf(i), {}, { preTurnMessages: [] }),
  },
  {
    name: "a partial correlation",
    author: "backend",
    turnBound: false,
    restoresCommand: false,
    typed: typedNothing,
    ownIds: 0,
    build: (i, slot) => backend(tokenOf(i), { muxMetadata: partialTurnMeta(slot) }),
  },
];
const kindNamed = (name: string): number => {
  const index = KINDS.findIndex((kind) => kind.name === name);
  if (index === -1) throw new Error(`no send kind ${name}`);
  return index;
};

// ---------------------------------------------------------------------------------------------
// The history grammar: up to eight operations on one queue. An add picks a kind, a dispatch
// boundary, send ids (its own, none, or an earlier add's: the same, under another digest, or
// partly), a dedupe key (addOnce) and the promote flag. The other operations are the queue's
// public reorders, removals and reads, at any point.
// ---------------------------------------------------------------------------------------------

/** `ids`: 0 its own, 1 none, 2 an earlier add's, 3 an earlier add's under another digest, 4 one of an earlier add's and a new one. */
interface AddOp {
  op: "add";
  kind: number;
  /** 0 no boundary (the queue's tool-end default), 1 tool-end, 2 turn-end. */
  mode: number;
  ids: number;
  ref: number;
  /** 0 add, 1 addOnce under a `p0:` key, 2 addOnce under a `p1:` key. */
  key: number;
  slot: number;
  promote: boolean;
}
type Op =
  | AddOp
  | { op: "dequeue" }
  | { op: "restore" }
  | { op: "send now" }
  | { op: "card"; mode: number }
  | { op: "remove turn"; ref: number }
  | { op: "remove head" }
  | { op: "remove dispatched" }
  | { op: "remove prefix"; prefix: number }
  | { op: "clear" };
interface History {
  ops: Op[];
}

const MAX_OPS = 8;
const MAX_REF = 7;
/** The plain composer and backend kinds, drawn more often so batches form. */
const isBlank = (kind: Kind): boolean => kind.name.startsWith("blank");
const BATCHING_KINDS = KINDS.flatMap((kind, index) => (kind.turnBound || isBlank(kind) ? [] : [index]));
const addOp: fc.Arbitrary<AddOp> = fc.record({
  op: fc.constant("add" as const),
  kind: fc.oneof(
    { arbitrary: fc.constantFrom(...BATCHING_KINDS), weight: 3 },
    { arbitrary: fc.nat({ max: KINDS.length - 1 }), weight: 2 }
  ),
  mode: fc.nat({ max: 2 }),
  ids: fc.oneof(
    { arbitrary: fc.constant(0), weight: 4 },
    { arbitrary: fc.nat({ max: 4 }), weight: 1 }
  ),
  ref: fc.nat({ max: MAX_REF }),
  key: fc.oneof(
    { arbitrary: fc.constant(0), weight: 4 },
    { arbitrary: fc.nat({ max: 2 }), weight: 1 }
  ),
  slot: fc.nat({ max: MAX_REF }),
  promote: fc.boolean(),
});
const op: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: addOp, weight: 12 },
  { arbitrary: fc.record({ op: fc.constant("dequeue" as const) }), weight: 2 },
  { arbitrary: fc.record({ op: fc.constant("restore" as const) }), weight: 2 },
  { arbitrary: fc.record({ op: fc.constant("send now" as const) }), weight: 1 },
  {
    arbitrary: fc.record({ op: fc.constant("card" as const), mode: fc.nat({ max: 1 }) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      op: fc.constant("remove turn" as const),
      ref: fc.nat({ max: MAX_REF }),
    }),
    weight: 1,
  },
  { arbitrary: fc.record({ op: fc.constant("remove head" as const) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant("remove dispatched" as const) }), weight: 1 },
  {
    arbitrary: fc.record({ op: fc.constant("remove prefix" as const), prefix: fc.nat({ max: 3 }) }),
    weight: 1,
  },
  { arbitrary: fc.record({ op: fc.constant("clear" as const) }), weight: 1 }
);
const historyArb: fc.Arbitrary<History> = fc.record({
  ops: fc.array(op, { minLength: 1, maxLength: MAX_OPS }),
});

// ---------------------------------------------------------------------------------------------
// The plan: each add resolved to the send it queues.
// ---------------------------------------------------------------------------------------------

type Step =
  | { op: "add"; send: Send }
  | { op: "dequeue" }
  | { op: "restore" }
  | { op: "send now" }
  | { op: "card"; mode: Mode }
  | { op: "remove turn"; handle: string }
  | { op: "remove head" }
  | { op: "remove dispatched" }
  | { op: "remove prefix"; prefix: string }
  | { op: "clear" };
interface Plan {
  steps: Step[];
}

const MODES: readonly (Mode | undefined)[] = [undefined, "tool-end", "turn-end"];
const KEY_FAMILIES = ["p0:", "p1:"];
const PREFIXES = ["p0:", "p1:", "p", ""];
const HANDLES = ["h0", "h1", "h2", ""];

/** The ids an add carries: its kind's own fresh ids, none, or ones an earlier add carried. */
function idsFor(add: AddOp, index: number, earlier: readonly Send[]): SendIdentity[] {
  const own = Array.from({ length: KINDS[add.kind].ownIds }, (_, n) => ({
    id: `s${index}.${n}`,
    digest: `d${index}.${n}`,
    // A minted id that no row has published yet (sendIds.ts); only the dispatch keeps the mark.
    ...(index % 2 === 0 ? { unpublished: true as const } : {}),
  }));
  if (add.ids === 0) return own;
  if (add.ids === 1) return [];
  const withIds = earlier.filter((send) => (send.internal.sendIdentities ?? []).length > 0);
  if (withIds.length === 0) return own;
  const source = withIds[add.ref % withIds.length].internal.sendIdentities ?? [];
  if (add.ids === 2) return source.map((identity) => ({ ...identity }));
  if (add.ids === 3)
    return source.map((identity) => ({ ...identity, digest: `${identity.digest}x` }));
  return [{ ...source[0] }, { id: `s${index}.new`, digest: `d${index}.new` }];
}

function resolveAdd(add: AddOp, index: number, earlier: readonly Send[]): Step {
  const kind = KINDS[add.kind];
  const built = kind.build(index, add.slot);
  const mode = MODES[add.mode];
  const ids = idsFor(add, index, earlier);
  const send: Send = {
    index,
    token: tokenOf(index),
    kind: add.kind,
    message: built.message,
    options:
      built.options === undefined
        ? undefined
        : { ...built.options, ...(mode !== undefined ? { queueDispatchMode: mode } : {}) },
    internal: {
      ...built.internal,
      ...(ids.length > 0 ? { sendIdentities: ids } : {}),
      ...(add.promote ? { promoteAheadOfHiddenTurnEnd: true as const } : {}),
    },
    hooks: built.hooks,
    ...(add.key > 0 ? { dedupeKey: `${KEY_FAMILIES[add.key - 1]}${add.slot % 3}` } : {}),
  };
  return { op: "add", send };
}

function resolve(history: History): Plan {
  const sends: Send[] = [];
  const steps = history.ops.map((operation, index): Step => {
    switch (operation.op) {
      case "add": {
        const step = resolveAdd(operation, index, sends);
        if (step.op === "add") sends.push(step.send);
        return step;
      }
      case "card":
        return { op: "card", mode: operation.mode === 0 ? "tool-end" : "turn-end" };
      case "remove turn":
        return { op: "remove turn", handle: HANDLES[operation.ref % HANDLES.length] };
      case "remove prefix":
        return { op: "remove prefix", prefix: PREFIXES[operation.prefix] };
      default:
        return { op: operation.op };
    }
  });
  return { steps };
}

// ---------------------------------------------------------------------------------------------
// The model: the accepted sends, grouped into turns by the docblock's rule. A plain send joins
// the newest group when that group is open and has the same author; a turn-bound send, a keyed
// send (D4) and a send whose ids overlap queued ids each start a sealed group. Reorders move
// whole groups; removals drop whole groups. Each dispatch, Stop restore and removal result is
// read off the groups. A group is the model's name for a queue entry; nothing in it is read
// from production.
// ---------------------------------------------------------------------------------------------

interface Group {
  sends: Send[];
  author: Author;
  sealed: boolean;
  mode: Mode;
  /** A reorder put this continuation behind an unrelated entry, so its correlation is gone. */
  stripped: boolean;
}

const kindOf = (send: Send): Kind => KINDS[send.kind];
const authorOf = (send: Send): Author => kindOf(send).author;
const filesOf = (send: Send): FilePart[] => send.options?.fileParts ?? [];
const idsOf = (send: Send): SendIdentity[] => send.internal.sendIdentities ?? [];
const isAutomatic = (send: Send): boolean => send.internal.acceptanceOrigin === "automatic";
const reviewsOf = (meta: Meta | undefined): unknown[] =>
  Array.isArray(meta?.reviews) ? (meta.reviews as unknown[]) : [];
const textOf = (send: Send): string => send.message.trim();
const joined = (texts: readonly string[]): string =>
  texts.filter((text) => text.length > 0).join("\n");

/** The ids queued now, by id (messageQueue.ts: "An id already queued is not queued twice"). */
const queuedDigests = (groups: readonly Group[]): Map<string, string> =>
  new Map(groups.flatMap((group) => group.sends.flatMap(idsOf)).map((x) => [x.id, x.digest]));

type IdOutcome = "none" | "fully queued" | "overlap" | "fresh";
function idOutcome(groups: readonly Group[], send: Send): IdOutcome {
  const ids = idsOf(send);
  if (ids.length === 0) return "none";
  const queued = queuedDigests(groups);
  if (ids.every((identity) => queued.get(identity.id) === identity.digest)) return "fully queued";
  return ids.some((identity) => queued.has(identity.id)) ? "overlap" : "fresh";
}

/** Why an add queues nothing, or undefined when it queues. */
function refusal(groups: readonly Group[], send: Send): "empty" | "ids" | "key" | undefined {
  // "Reject if both text and file parts are empty".
  if (textOf(send).length === 0 && filesOf(send).length === 0) return "empty";
  if (idOutcome(groups, send) === "fully queued") return "ids";
  // addOnce: "Returns true if the message was queued"; a key is held while its entry is queued.
  const key = send.dedupeKey;
  if (key !== undefined && groups.some((group) => group.sends.some((s) => s.dedupeKey === key)))
    return "key";
  return undefined;
}

/** The ids of a workspace turn's correlation, when the metadata names all three as strings (L11). */
function correlationIdsOf(meta: Meta | undefined): string[] | undefined {
  if (meta?.type !== "workspace-turn-task") return undefined;
  const ids = CORRELATION_IDS.map((field) => meta[field]);
  return ids.every((id) => typeof id === "string") ? (ids as string[]) : undefined;
}
/** Workspace-turn metadata that names no full correlation (L11). */
function isPartial(send: Send): boolean {
  const meta = send.options?.muxMetadata;
  return meta?.type === "workspace-turn-task" && correlationIdsOf(meta) === undefined;
}
/** A workspace turn's correlation, while the group still carries it. */
function correlationOf(group: Group): string | undefined {
  if (group.stripped) return undefined;
  return correlationIdsOf(group.sends[0].options?.muxMetadata)?.join("|");
}

/**
 * messageQueue.ts revalidateWorkspaceTurnCorrelations: a continuation report that a reorder puts
 * behind an entry of another turn (or of no turn) loses its correlation, so it cannot settle the
 * superseded turn.
 */
function revalidate(groups: Group[]): void {
  let unrelated = false;
  let prior: string | undefined;
  for (const group of groups) {
    const correlation = correlationOf(group);
    if (correlation === undefined) {
      unrelated = true;
    } else if (unrelated || (prior !== undefined && prior !== correlation)) {
      unrelated = true;
      if (group.sends[0].internal.workspaceTurnContinuation === true) group.stripped = true;
    } else {
      prior ??= correlation;
    }
  }
}

/**
 * Where a promoted tool-end group goes: ahead of the hidden turn-end groups after the last user
 * group, never ahead of a user group ("a promoted entry must never sit behind a live hidden
 * turn-end entry ... except behind a user-authored entry, which it never passes").
 */
function promotedIndex(groups: readonly Group[]): number {
  let floor = groups.length;
  while (floor > 0 && groups[floor - 1].author !== "user") floor -= 1;
  const blocking = groups.findIndex((group, index) => index >= floor && group.mode === "turn-end");
  return blocking === -1 ? groups.length : blocking;
}

/** Where an add went: into the newest group, into a new last group, or promoted ahead of queued groups. */
type Placement = "joined" | "last" | "promoted";
/** Queue the send. */
function enqueue(groups: Group[], send: Send): Placement {
  const tail = groups.at(-1);
  const mode = send.options?.queueDispatchMode ?? "tool-end";
  const seals =
    kindOf(send).turnBound || send.dedupeKey !== undefined || idOutcome(groups, send) === "overlap";
  if (tail !== undefined && !tail.sealed && !seals && tail.author === authorOf(send)) {
    tail.sends.push(send);
    // "tool-end is sticky within an entry".
    if (mode === "tool-end") tail.mode = "tool-end";
    return "joined";
  }
  const group: Group = {
    sends: [send],
    author: authorOf(send),
    sealed: seals,
    mode,
    stripped: false,
  };
  if (send.internal.promoteAheadOfHiddenTurnEnd === true && mode === "tool-end") {
    const index = promotedIndex(groups);
    groups.splice(index, 0, group);
    if (index === groups.length - 1) return "last";
    revalidate(groups);
    return "promoted";
  }
  groups.push(group);
  return "last";
}

/** The group's metadata: its first send's ("first muxMetadata preserved"), with every later send's reviews. */
function metaOf(group: Group): Meta | undefined {
  const first = group.sends.findIndex((send) => send.options?.muxMetadata !== undefined);
  const meta = first === -1 ? undefined : group.sends[first].options?.muxMetadata;
  if (group.stripped) {
    // The stripped continuation keeps its peer attribution, as plain peer metadata.
    const trigger = meta?.agentPeerMessageTrigger as Meta | undefined;
    return trigger === undefined ? undefined : { type: "agent-peer-message", ...trigger };
  }
  if (meta === undefined) return undefined;
  const batched = group.sends
    .slice(first + 1)
    .flatMap((send) => reviewsOf(send.options?.muxMetadata));
  return batched.length === 0 ? meta : { ...meta, reviews: [...reviewsOf(meta), ...batched] };
}

/** "Explicit pause is sticky within an entry (a batched steer must not unpause)"; otherwise the latest policy. */
function policyOf(group: Group): string | undefined {
  let policy: string | undefined;
  for (const send of group.sends) {
    const own = send.options?.goalInterventionPolicy;
    policy = policy === "pause" || own === "pause" ? "pause" : (own ?? policy);
  }
  return policy;
}

/** The latest send's options ("latest options win"), without the per-send fields. */
function latestOptionsOf(group: Group): Record<string, unknown> | undefined {
  const latest = group.sends.filter((send) => send.options !== undefined).at(-1)?.options;
  if (latest === undefined) return undefined;
  // The entry's metadata (metaOf) replaces the latest send's own.
  const {
    fileParts: _files,
    authoredText: _authored,
    queueDispatchMode: _mode,
    muxMetadata: _meta,
    ...rest
  } = latest;
  const policy = policyOf(group);
  return { ...rest, ...(policy !== undefined ? { goalInterventionPolicy: policy } : {}) };
}

/** The hooks the group's dispatch carries, each named by the token of the send that handed it over. */
function hooksOf(group: Group): Partial<Record<Hook, string>> {
  const hooks: Partial<Record<Hook, string>> = {};
  for (const send of group.sends)
    for (const hook of send.hooks)
      if (!(group.stripped && CORRELATION_HOOKS.has(hook))) hooks[hook] = send.token;
  return hooks;
}

interface DispatchData {
  message: string;
  mode?: Mode;
  options?: Record<string, unknown>;
  internal?: Record<string, unknown>;
}

function internalOf(group: Group): Record<string, unknown> | undefined {
  const { sends } = group;
  const creator = sends[0].internal;
  const automatic = sends.every(isAutomatic);
  const synthetic = sends.every((send) => send.internal.synthetic === true);
  const agentInitiated = sends.every((send) => send.internal.agentInitiated === true);
  const hooks = hooksOf(group);
  const ids = sends.flatMap(idsOf);
  const preTurn = sends.flatMap((send) => send.internal.preTurnMessages ?? []);
  const skipCompaction = sends.some((send) => send.internal.skipOnSendCompaction === true);
  const skipHooks = sends.some((send) => send.internal.skipPromptHooks === true);
  const internal = {
    ...(ids.length > 0 ? { sendIdentities: ids } : {}),
    ...(automatic ? { acceptanceOrigin: "automatic" } : {}),
    ...(synthetic ? { synthetic: true } : {}),
    ...(agentInitiated ? { agentInitiated: true } : {}),
    ...(creator.goalKind !== undefined
      ? { goalKind: creator.goalKind, goalId: creator.goalId }
      : {}),
    ...(creator.taskTurnKind !== undefined ? { taskTurnKind: creator.taskTurnKind } : {}),
    ...hooks,
    ...(preTurn.length > 0 ? { preTurnMessages: preTurn } : {}),
    ...(skipCompaction ? { skipOnSendCompaction: true } : {}),
    ...(skipHooks ? { skipPromptHooks: true } : {}),
  };
  // A plain user send dispatches with no internal options.
  return Object.keys(internal).length > 0 ? internal : undefined;
}

/** What dequeueNext hands the session for the group: joined texts, every file, first metadata, latest options. */
function dispatchOf(group: Group): DispatchData {
  const files = group.sends.flatMap(filesOf);
  const options = latestOptionsOf(group);
  const internal = internalOf(group);
  return {
    message: joined(group.sends.map(textOf)),
    mode: group.mode,
    ...(options !== undefined
      ? {
          options: {
            ...options,
            ...(metaOf(group) !== undefined ? { muxMetadata: metaOf(group) } : {}),
            ...(files.length > 0 ? { fileParts: files } : {}),
          },
        }
      : {}),
    ...(internal !== undefined ? { internal } : {}),
  };
}

// Stop. Only the user's own manual groups come back (restorableEntries).
const restorable = (groups: readonly Group[]): Group[] =>
  groups.filter((group) => group.author === "user" && !group.sends.every(isAutomatic));

/** A /compact's own follow-up, kept under parsed.followUpContent. */
function followUpOf(group: Group): { fileParts?: FilePart[]; reviews?: unknown[] } {
  const meta = group.sends[0].options?.muxMetadata;
  if (meta?.type !== "compaction-request") return {};
  return ((meta.parsed as Meta | undefined)?.followUpContent ?? {}) as {
    fileParts?: FilePart[];
    reviews?: unknown[];
  };
}
const authoredOf = (send: Send): string => (send.options?.authoredText ?? textOf(send)).trim();
/** What the composer gets back: a lone command send's typed command, else the authored texts. */
function restoredText(group: Group): string {
  const [first] = group.sends;
  if (group.sends.length === 1 && kindOf(first).restoresCommand)
    return String(first.options?.muxMetadata?.rawCommand);
  return joined(group.sends.filter((send) => textOf(send).length > 0).map(authoredOf));
}
const restoredFilesOf = (group: Group): FilePart[] => [
  ...(followUpOf(group).fileParts ?? []),
  ...group.sends.flatMap(filesOf),
];
const restoredReviewsOf = (group: Group): unknown[] => [
  ...(followUpOf(group).reviews ?? []),
  ...reviewsOf(metaOf(group)),
];

/** The send Stop holds for a group: the dispatch's send, re-sendable as it is. */
function heldSendOf(group: Group): Record<string, unknown> | undefined {
  const options = latestOptionsOf(group);
  if (options === undefined) return undefined;
  const files = group.sends.flatMap(filesOf);
  const texts = group.sends.filter((send) => textOf(send).length > 0);
  const message = texts.map(textOf).join("\n");
  const authored = texts.map(authoredOf).join("\n");
  const meta = metaOf(group);
  const ids = group.sends.flatMap(idsOf).map(({ id, digest }) => ({ id, digest }));
  return {
    message,
    options: {
      ...options,
      ...(meta !== undefined ? { muxMetadata: meta } : {}),
      ...(files.length > 0 ? { fileParts: files } : {}),
      ...(authored !== message ? { authoredText: authored } : {}),
    },
    displayText: restoredText(group),
    attachmentCount: files.length,
    reviewCount: restoredReviewsOf(group).length,
    ...(ids.length > 0 ? { sendIdentities: ids } : {}),
  };
}

interface RestoreData {
  input?: { text: string; fileParts: FilePart[]; reviews?: unknown[] };
  inputs: Record<string, unknown>[];
  held: Record<string, unknown>[];
}
function restoreOf(groups: readonly Group[]): RestoreData {
  const own = restorable(groups);
  const reviews = own.flatMap(restoredReviewsOf);
  return {
    ...(own.length > 0
      ? {
          input: {
            text: joined(own.map(restoredText)),
            fileParts: own.flatMap(restoredFilesOf),
            ...(reviews.length > 0 ? { reviews } : {}),
          },
        }
      : {}),
    inputs: own.map((group) => {
      const files = restoredFilesOf(group);
      const groupReviews = restoredReviewsOf(group);
      return {
        text: restoredText(group),
        ...(files.length > 0 ? { fileParts: files } : {}),
        ...(groupReviews.length > 0 ? { reviews: groupReviews } : {}),
        sendIds: group.sends.flatMap(idsOf).map(({ id }) => id),
      };
    }),
    held: own.flatMap((group): Record<string, unknown>[] => {
      const held = heldSendOf(group);
      return held === undefined ? [] : [held];
    }),
  };
}

/** The callbacks a removal hands back for a removed group (QueueClearCallbacks). */
function clearCallbacksOf(group: Group): Record<string, string> {
  const hooks = hooksOf(group);
  return Object.fromEntries(
    CLEAR_HOOKS.flatMap((hook) => (hooks[hook] ? [[hook, hooks[hook]]] : []))
  );
}

/** One dispatch the model predicts, with the sends it holds. */
interface Predicted {
  checkpoint: string;
  sends: Send[];
  sealed: boolean;
  /** A reorder stripped the group's workspace-turn correlation. */
  stripped: boolean;
  /** A removal ran earlier in the history (L8's domain). */
  afterRemoval: boolean;
  data: DispatchData;
}
type Expectation =
  | {
      op: "add";
      send: Send;
      refused: ReturnType<typeof refusal>;
      ids: IdOutcome;
      /** The newest group when the send arrived. */
      tail?: { first: Send; sealed: boolean; author: Author };
      /** Where the send went; undefined when the add was refused. */
      placed?: Placement;
      /** The send that holds the add's dedupe key after the add (L10), when it has a key. */
      keyHolder?: Send;
    }
  | { op: "dequeue"; predicted?: Predicted }
  | { op: "restore"; restore: RestoreData; afterRemoval: boolean; restored: Send[][] }
  | { op: "send now" | "card"; returned: boolean; moved: boolean }
  | {
      op: "remove turn" | "remove head" | "remove dispatched";
      returned: Record<string, string> | null;
      removed: Send[];
      /** remove turn: the handle and the handles of the correlations queued then. */
      handle?: string;
      handles?: string[];
      /** remove turn: the string handles of queued metadata that is no correlation (L11). */
      partialHandles?: unknown[];
    }
  | {
      op: "remove prefix";
      returned: { removedCount: number; callbacks: Record<string, string>[] };
      removed: Send[];
      prefix: string;
      keyed: number;
    }
  | { op: "clear"; removed: Send[] };
interface Expected {
  steps: Expectation[];
  drain: Predicted[];
}
/** Every dispatch the model predicts, in order: the dequeues of the history, then the drain. */
const predictedDispatches = (expected: Expected): Predicted[] => [
  ...expected.steps.flatMap((step) =>
    step.op === "dequeue" && step.predicted ? [step.predicted] : []
  ),
  ...expected.drain,
];

const stepCheckpoint = (index: number, step: Step): string => `step ${index} ${step.op}`;
const entryCheckpoint = (index: number, step: Step): string =>
  `${stepCheckpoint(index, step)} entry`;
const drainCheckpoint = (index: number): string => `drain ${index}`;

/** The model, one step at a time over the groups. */
function predict(plan: Plan): Expected {
  const groups: Group[] = [];
  let afterRemoval = false;
  const dispatch = (checkpoint: string): Predicted | undefined => {
    const group = groups.shift();
    return group === undefined
      ? undefined
      : {
          checkpoint,
          sends: group.sends,
          sealed: group.sealed,
          stripped: group.stripped,
          afterRemoval,
          data: dispatchOf(group),
        };
  };
  const take = (index: number): Group[] => (index === -1 ? [] : groups.splice(index, 1));
  const steps = plan.steps.map((step, index): Expectation => {
    switch (step.op) {
      case "add": {
        const refused = refusal(groups, step.send);
        const ids = idOutcome(groups, step.send);
        const last = groups.at(-1);
        const tail = last && { first: last.sends[0], sealed: last.sealed, author: last.author };
        const placed = refused === undefined ? enqueue(groups, step.send) : undefined;
        const key = step.send.dedupeKey;
        const keyHolder =
          key === undefined
            ? undefined
            : groups.flatMap((group) => group.sends).find((send) => send.dedupeKey === key);
        return {
          op: "add",
          send: step.send,
          refused,
          ids,
          ...(tail ? { tail } : {}),
          ...(placed ? { placed } : {}),
          ...(keyHolder ? { keyHolder } : {}),
        };
      }
      case "dequeue":
        return { op: "dequeue", predicted: dispatch(stepCheckpoint(index, step)) };
      case "restore":
        return {
          op: "restore",
          restore: restoreOf(groups),
          afterRemoval,
          restored: restorable(groups).map((group) => group.sends),
        };
      case "send now": {
        // "Move the oldest user-authored entry to the head".
        const at = groups.findIndex((group) => group.author === "user");
        if (at > 0) {
          groups.unshift(...groups.splice(at, 1));
          revalidate(groups);
        }
        return { op: "send now", returned: at !== -1, moved: at > 0 };
      }
      case "card": {
        // "Keep those entries together at the FIFO head so a hidden predecessor cannot contradict that choice."
        const visible = groups.filter((group) => group.author === "user");
        for (const group of visible) group.mode = step.mode;
        const hidden = groups.filter((group) => group.author !== "user");
        const moved = groups.some((group, at) => group !== [...visible, ...hidden][at]);
        if (visible.length > 0) {
          groups.splice(0, groups.length, ...visible, ...hidden);
          revalidate(groups);
        }
        return { op: "card", returned: visible.length > 0, moved: visible.length > 0 && moved };
      }
      case "remove turn": {
        afterRemoval = true;
        const handles = groups.flatMap((group) => correlationOf(group)?.split("|", 1) ?? []);
        const partialHandles = groups
          .flatMap((group) => group.sends)
          .filter(isPartial)
          .map((send) => metaIn(send)?.taskHandleId);
        const at =
          step.handle.length === 0
            ? -1
            : groups.findIndex(
                (group) => correlationOf(group)?.startsWith(`${step.handle}|`) === true
              );
        const [removed] = take(at);
        return {
          op: step.op,
          returned: removed ? clearCallbacksOf(removed) : null,
          removed: removed?.sends ?? [],
          handle: step.handle,
          handles,
          partialHandles,
        };
      }
      case "remove head": {
        afterRemoval = true;
        const [removed] = take(groups.length > 0 ? 0 : -1);
        return {
          op: step.op,
          returned: removed ? clearCallbacksOf(removed) : null,
          removed: removed?.sends ?? [],
        };
      }
      case "remove dispatched":
        afterRemoval = true;
        return { op: step.op, returned: null, removed: [] };
      case "remove prefix": {
        afterRemoval = true;
        // D4: a keyed send owns its group, so a matching key takes the whole group.
        const matches = (group: Group) =>
          step.prefix.length > 0 &&
          group.sends.some((send) => send.dedupeKey?.startsWith(step.prefix) === true);
        const removed = groups.filter(matches);
        const keyed = groups.filter((group) => group.sends[0].dedupeKey !== undefined).length;
        groups.splice(0, groups.length, ...groups.filter((group) => !matches(group)));
        return {
          op: step.op,
          prefix: step.prefix,
          keyed,
          returned: {
            removedCount: removed.length,
            callbacks: removed
              .map(clearCallbacksOf)
              .filter((callbacks) => Object.keys(callbacks).length > 0),
          },
          removed: removed.flatMap((group) => group.sends),
        };
      }
      case "clear": {
        afterRemoval = true;
        return {
          op: "clear",
          removed: groups.splice(0, groups.length).flatMap((group) => group.sends),
        };
      }
    }
  });
  const drain: Predicted[] = [];
  while (groups.length > 0) drain.push(dispatch(drainCheckpoint(drain.length)) as Predicted);
  return { steps, drain };
}

// ---------------------------------------------------------------------------------------------
// The driver: one real MessageQueue per history. Each hook is a fresh function or object that
// the driver tags with its send's token, so a dispatch or a removal result is recorded as data
// naming the send whose hook it carries. Each dispatch's transcript bubble is built the way the
// session persists the row (its message and its muxMetadata, agentSession.ts "Pass through
// frontend metadata as black-box") and the renderer reads it.
// ---------------------------------------------------------------------------------------------

type Outcome = { returned: unknown } | { threw: string };
function attempt(call: () => unknown): Outcome {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** The value as plain data: undefined members dropped, tagged hooks named by their send's token. */
function dataOf(value: unknown, tags: ReadonlyMap<unknown, string>): unknown {
  const tag = tags.get(value);
  if (tag !== undefined) return tag;
  if (typeof value === "function") return "<untagged function>";
  if (Array.isArray(value)) return value.map((item) => dataOf(item, tags));
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return "<untagged object>";
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      item === undefined ? [] : [[key, dataOf(item, tags)]]
    )
  );
}

/** What the transcript shows for a dispatched row: hidden, or the user bubble's text. */
function bubbleOf(
  message: string,
  options: { muxMetadata?: unknown; fileParts?: FilePart[] } | undefined
) {
  const muxMetadata = options?.muxMetadata as Meta | undefined;
  // StreamingMessageAggregator hides workflow-result rows before it builds any bubble.
  if (muxMetadata?.type === "workflow-result") return { hidden: true };
  const row = {
    id: "row",
    role: "user",
    parts: [
      { type: "text", text: message },
      ...(options?.fileParts ?? []).map((part) => ({ type: "file", ...part })),
    ],
    metadata: { historySequence: 1, timestamp: 1, muxMetadata },
  } as unknown as MuxMessage;
  const shown = buildDisplayedMessagesForMessage({
    message: row,
    hasActiveStream: false,
    isContextBoundaryMessage: () => false,
  });
  const user = shown.find((displayed) => displayed.type === "user");
  return { hidden: false, content: user && "content" in user ? String(user.content) : undefined };
}

/** A drain that never empties is a mutant's endless loop: stop it with a structured error. */
const DRAIN_BOUND = 64;

function drive(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  const queue = new MessageQueue();
  const tags = new Map<unknown, string>();
  // Entry ids are random: name each by its first appearance, so a trace is deterministic.
  const entryNames = new Map<string, string>();
  const entryNameOf = (id: unknown): unknown => {
    if (typeof id !== "string" || id.length === 0) return id;
    if (!entryNames.has(id)) entryNames.set(id, `entry ${entryNames.size}`);
    return entryNames.get(id);
  };
  let dispatched: unknown = {};
  const hooksFor = (send: Send) => {
    const made: Record<string, unknown> = {};
    for (const hook of send.hooks) {
      const value =
        hook === "cancelSignal"
          ? new AbortController().signal
          : hook === "cancelState"
            ? { canceledBeforeAcceptance: false }
            : hook === "admissionStale"
              ? () => false
              : () => undefined;
      tags.set(value, send.token);
      made[hook] = value;
    }
    return made;
  };
  const dequeue = () => {
    // The head as the session reads it before a dispatch (read, not owned).
    const candidate = queue.getNextQueueCutCandidate();
    dispatched = queue.peekNext()?.identity ?? dispatched;
    const next = queue.dequeueNext();
    const { entryId, enqueuedAtMs: _at, ...rest } = next;
    return {
      dispatch: dataOf({ ...rest, mode: candidate?.dispatchMode }, tags),
      ...(candidate !== undefined
        ? {
            bubble: bubbleOf(next.message, next.options),
            identity: dataOf(
              { entryId: entryNameOf(entryId), queued: entryNameOf(candidate.entryId) },
              tags
            ),
          }
        : {}),
    };
  };
  plan.steps.forEach((step, index) => {
    const checkpoint = stepCheckpoint(index, step);
    switch (step.op) {
      case "add": {
        const { send } = step;
        const preTurnMessages = (send.internal.preTurnMessages ?? []).map((id) => {
          const row = {
            id,
            role: "assistant",
            parts: [],
            metadata: { muxMetadata: { type: "family-message" } },
          };
          tags.set(row, id);
          return row as unknown as MuxMessage;
        });
        const options =
          send.options === undefined
            ? undefined
            : (structuredClone(send.options) as SendMessageOptions & { fileParts?: FilePart[] });
        const { preTurnMessages: _ids, ...flags } = structuredClone(send.internal);
        const internal = {
          ...flags,
          ...(send.internal.preTurnMessages !== undefined ? { preTurnMessages } : {}),
          ...hooksFor(send),
        };
        // A caller with nothing to say passes no internal options at all (the queue API allows it).
        const passed = Object.keys(internal).length > 0 ? internal : undefined;
        const key = send.dedupeKey;
        observe(
          checkpoint,
          attempt(() =>
            key === undefined
              ? queue.add(send.message, options, passed)
              : queue.addOnce(send.message, options, key, passed)
          )
        );
        // The enqueuer's own bookkeeping reads the keyed entry's id while it is queued (L10).
        if (key !== undefined)
          observe(
            entryCheckpoint(index, step),
            attempt(() => entryNameOf(queue.getEntryIdByDedupeKey(key)))
          );
        return;
      }
      case "dequeue":
        observe(checkpoint, attempt(dequeue));
        return;
      case "restore":
        observe(
          checkpoint,
          attempt(() =>
            dataOf(
              {
                input: queue.getInputForRestore(),
                inputs: queue.getInputsForRestore(),
                held: queue.getRestorableManualSends(),
              },
              tags
            )
          )
        );
        return;
      case "send now":
        observe(
          checkpoint,
          attempt(() => queue.prioritizeNextUserEntry())
        );
        return;
      case "card":
        observe(
          checkpoint,
          attempt(() => queue.setVisibleQueueDispatchMode(step.mode))
        );
        return;
      case "remove turn":
        observe(
          checkpoint,
          attempt(() => dataOf(queue.removeWorkspaceTurn(step.handle), tags))
        );
        return;
      case "remove head":
        observe(
          checkpoint,
          attempt(() => dataOf(queue.removeEntry(queue.peekNext()?.identity), tags))
        );
        return;
      case "remove dispatched":
        observe(
          checkpoint,
          attempt(() => dataOf(queue.removeEntry(dispatched), tags))
        );
        return;
      case "remove prefix":
        observe(
          checkpoint,
          attempt(() => dataOf(queue.removeByDedupeKeyPrefix(step.prefix), tags))
        );
        return;
      case "clear":
        observe(
          checkpoint,
          attempt(() => queue.clear())
        );
        return;
    }
  });
  for (let index = 0; !queue.isEmpty(); index += 1) {
    if (index === DRAIN_BOUND) {
      observe("drain bound", {
        threw: `the queue still held entries after ${DRAIN_BOUND} dispatches`,
      });
      return;
    }
    observe(drainCheckpoint(index), attempt(dequeue));
  }
}

// ---------------------------------------------------------------------------------------------
// The check's reads. A dispatch is found by its first send's token (or, with no text, its first
// file), so a law judges the dispatch that holds a send whatever entry objects production built.
// ---------------------------------------------------------------------------------------------

type Observations = readonly { checkpoint: string; value: unknown }[];
interface Seen {
  checkpoint: string;
  dispatch: DispatchData;
  bubble?: { hidden: boolean; content?: string };
  /** dequeueNext's entryId, and the id the head had just before (getNextQueueCutCandidate). */
  identity?: { entryId?: unknown; queued?: unknown };
}

/** A call that threw breaks "no throw" before any other law can judge it. */
function thrown(observations: Observations): Verdict | undefined {
  for (const { checkpoint, value } of observations)
    if (typeof value === "object" && value !== null && "threw" in value)
      return violation(
        checkpoint,
        `the call threw ${String((value as { threw: string }).threw)}`,
        "no throw"
      );
  return undefined;
}
const returnedAt = (observations: Observations, checkpoint: string): unknown =>
  (
    observations.find((observation) => observation.checkpoint === checkpoint)?.value as
      | { returned?: unknown }
      | undefined
  )?.returned;

/** Every observed dispatch of a queued entry, in order (an empty queue's dequeue holds none). */
function seenDispatches(plan: Plan, observations: Observations): Seen[] {
  const seen: Seen[] = [];
  const keep = (checkpoint: string) => {
    const value = returnedAt(observations, checkpoint) as
      | Omit<Seen, "checkpoint">
      | undefined;
    if (value !== undefined && value.dispatch.mode !== undefined)
      seen.push({ checkpoint, ...value });
  };
  plan.steps.forEach((step, index) => {
    if (step.op === "dequeue") keep(stepCheckpoint(index, step));
  });
  for (let index = 0; observations.some((o) => o.checkpoint === drainCheckpoint(index)); index += 1)
    keep(drainCheckpoint(index));
  return seen;
}

const filesIn = (dispatch: DispatchData): string[] =>
  ((dispatch.options?.fileParts ?? []) as FilePart[]).map((part) => part.url);
const tokensIn = (dispatch: DispatchData): string[] => dispatch.message.match(/<t\d+>/g) ?? [];
/** The observed dispatch that holds the send. */
function holding(seen: readonly Seen[], send: Send): Seen | undefined {
  const [file] = filesOf(send);
  return textOf(send).length > 0
    ? seen.find((dispatch) => tokensIn(dispatch.dispatch).includes(send.token))
    : seen.find((dispatch) => file !== undefined && filesIn(dispatch.dispatch).includes(file.url));
}

/** The predicted dispatch against the one that holds its first send. */
function sameDispatch(
  seen: readonly Seen[],
  predicted: Predicted,
  law: string,
  project = (data: DispatchData): unknown => data
): Verdict | undefined {
  const observed = holding(seen, predicted.sends[0]);
  if (observed === undefined)
    return violation(predicted.checkpoint, `no dispatch holds ${predicted.sends[0].token}`, law);
  return differs(
    observed.checkpoint,
    law,
    project(observed.dispatch),
    project(predicted.data),
    `the dispatch holding ${predicted.sends[0].token} differs from the owed dispatch`
  );
}

const firstOf = (verdicts: Iterable<Verdict | undefined>): Verdict => {
  for (const verdict of verdicts) if (verdict !== undefined) return verdict;
  return pass;
};

// ---------------------------------------------------------------------------------------------
// The laws' checks. Each reads the shared model through its own projection.
// ---------------------------------------------------------------------------------------------

const L1 = "every send once, in order";
const L2 = "turn-bound sends own their turn";
const L3 = "a batch carries every send's notes";
const L4 = "the transcript shows what was sent";
const L5 = "a queued /compact runs as a compaction";
const L6 = "Stop gives back what dispatch would send";
const L7 = "a send id queues once";
const L8 = "removal takes only its own";
const L9 = "no throw";
const L10 = "an entry keeps its identity";
const L11 = "a partial correlation is no turn";

const isCompaction = (send: Send): boolean =>
  send.options?.muxMetadata?.type === "compaction-request";

function checkOrder(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  const owed = predictedDispatches(expected);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const [index, step] of expected.steps.entries()) {
        const checkpoint = stepCheckpoint(index, plan.steps[index]);
        // Whether the add queued its send (an id refusal is L7's).
        if (step.op === "add" && step.refused !== "ids")
          yield differs(
            checkpoint,
            L1,
            returnedAt(observations, checkpoint),
            step.refused === undefined
          );
        if (step.op === "send now" || step.op === "card")
          yield differs(checkpoint, L1, returnedAt(observations, checkpoint), step.returned);
      }
      yield differs(
        "dispatches",
        L1,
        seen.map((s) => tokensIn(s.dispatch)).flat(),
        owed.map((p) => tokensIn(p.data)).flat(),
        "the dispatched texts differ from the sends, once each and in order"
      );
      yield differs(
        "dispatches",
        L1,
        seen.map((s) => filesIn(s.dispatch)).flat(),
        owed.map((p) => filesIn(p.data)).flat(),
        "the dispatched files differ from the sends' files, once each and in order"
      );
    })()
  );
}

/** Each hook tag and the number of dispatches that carry it. */
function hookCounts(
  dispatches: readonly DispatchData[],
  tokens: ReadonlySet<string>
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const dispatch of dispatches)
    for (const token of new Set(
      Object.entries(dispatch.internal ?? {}).flatMap(([key, value]) =>
        (SEALING_HOOKS.has(key as Hook) || key === "cancelState") &&
        typeof value === "string" &&
        tokens.has(value)
          ? [value]
          : []
      )
    ))
      counts[token] = (counts[token] ?? 0) + 1;
  return counts;
}

function checkTurnBound(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  const owed = predictedDispatches(expected);
  const turnBound = new Set(
    owed
      .flatMap((p) => p.sends)
      .filter((send) => kindOf(send).turnBound)
      .map((send) => send.token)
  );
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const predicted of owed) if (predicted.sealed) yield sameDispatch(seen, predicted, L2);
      // A turn-bound send's callbacks reach exactly the one dispatch that holds it.
      yield differs(
        "dispatches",
        L2,
        hookCounts(
          seen.map((s) => s.dispatch),
          turnBound
        ),
        hookCounts(
          owed.map((p) => p.data),
          turnBound
        ),
        "a turn-bound send's callbacks reach another number of dispatches"
      );
    })()
  );
}

function checkBatch(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const predicted of predictedDispatches(expected))
        if (!predicted.sealed) yield sameDispatch(seen, predicted, L3);
    })()
  );
}

function checkTranscript(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const predicted of predictedDispatches(expected))
        for (const send of predicted.sends) {
          const typed = authorOf(send) === "user" ? kindOf(send).typed(send.index) : [];
          if (typed.length === 0) continue;
          const observed = holding(seen, send);
          if (observed === undefined) {
            yield violation(predicted.checkpoint, `no dispatch holds ${send.token}`, L4);
            continue;
          }
          const shown =
            observed.bubble?.hidden === false ? (observed.bubble.content ?? "") : undefined;
          for (const text of typed)
            if (shown === undefined || !shown.includes(text))
              yield violation(
                observed.checkpoint,
                `the transcript ${shown === undefined ? "hides the row" : `shows ${JSON.stringify(shown)}`}, not ${JSON.stringify(text)} that the user typed`,
                L4,
                { actual: observed.bubble, expected: typed }
              );
        }
    })()
  );
}

function checkCompaction(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  const own = ({ message, options }: DispatchData) => ({ message, options });
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const predicted of predictedDispatches(expected))
        if (predicted.sends.some(isCompaction)) yield sameDispatch(seen, predicted, L5, own);
    })()
  );
}

function checkRestore(plan: Plan, observations: Observations, expected: Expected): Verdict {
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const [index, step] of expected.steps.entries())
        if (step.op === "restore") {
          const checkpoint = stepCheckpoint(index, plan.steps[index]);
          const observed = returnedAt(observations, checkpoint) as RestoreData | undefined;
          yield differs(
            checkpoint,
            L6,
            observed?.held,
            step.restore.held,
            "a held send differs from what dispatch would send"
          );
          yield differs(
            checkpoint,
            L6,
            { input: observed?.input, inputs: observed?.inputs },
            { input: step.restore.input, inputs: step.restore.inputs },
            "the composer restore differs from the user's queued input"
          );
        }
    })()
  );
}

function checkSendIds(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  const owed = predictedDispatches(expected);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const [index, step] of expected.steps.entries())
        if (step.op === "add" && (step.ids === "fully queued" || step.ids === "overlap")) {
          const checkpoint = stepCheckpoint(index, plan.steps[index]);
          yield differs(
            checkpoint,
            L7,
            returnedAt(observations, checkpoint),
            step.refused === undefined,
            step.ids === "fully queued"
              ? "a re-send of queued ids was queued again"
              : "a send that shares a queued id was refused"
          );
          // An overlapping send dispatches alone.
          const predicted = owed.find((p) => p.sends.includes(step.send));
          if (step.ids === "overlap" && predicted !== undefined)
            yield sameDispatch(seen, predicted, L7);
        }
    })()
  );
}

function checkRemoval(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const [index, step] of expected.steps.entries()) {
        const checkpoint = stepCheckpoint(index, plan.steps[index]);
        if (
          step.op === "remove turn" ||
          step.op === "remove head" ||
          step.op === "remove dispatched" ||
          step.op === "remove prefix"
        )
          yield differs(
            checkpoint,
            L8,
            returnedAt(observations, checkpoint),
            step.returned,
            "the removal's result differs from the entry it owed to remove"
          );
        if (
          step.op === "remove turn" ||
          step.op === "remove head" ||
          step.op === "remove prefix" ||
          step.op === "clear"
        )
          for (const send of step.removed) {
            const observed = holding(seen, send);
            if (observed !== undefined)
              yield violation(
                observed.checkpoint,
                `${send.token} was removed but still dispatched`,
                L8
              );
          }
        if (step.op === "restore" && step.afterRemoval)
          yield differs(
            checkpoint,
            L8,
            returnedAt(observations, checkpoint),
            step.restore,
            "after a removal, Stop restores another queue"
          );
      }
      for (const predicted of predictedDispatches(expected))
        if (predicted.afterRemoval) yield sameDispatch(seen, predicted, L8);
    })()
  );
}

function checkNoThrow(plan: Plan, observations: Observations, expected: Expected): Verdict {
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const [index, step] of expected.steps.entries()) {
        const checkpoint = stepCheckpoint(index, plan.steps[index]);
        const returned = returnedAt(observations, checkpoint);
        if (step.op === "add" && typeof returned !== "boolean")
          yield violation(
            checkpoint,
            `the add returned ${JSON.stringify(returned)}, not a boolean`,
            L9
          );
        // dequeueNext on an empty queue returns `{ message: "" }`.
        if (step.op === "dequeue" && step.predicted === undefined)
          yield differs(
            checkpoint,
            L9,
            returned,
            { dispatch: { message: "" } },
            "a dequeue of the empty queue returned something else"
          );
      }
    })()
  );
}

function checkIdentity(plan: Plan, observations: Observations, expected: Expected): Verdict {
  const seen = seenDispatches(plan, observations);
  return firstOf(
    (function* () {
      yield thrown(observations);
      const firstWith = new Map<string, string>();
      for (const { checkpoint, identity } of seen) {
        const id = identity?.entryId;
        if (typeof id !== "string" || id.length === 0) {
          yield violation(checkpoint, `the dispatch carries entry id ${JSON.stringify(id)}`, L10);
          continue;
        }
        yield differs(
          checkpoint,
          L10,
          id,
          identity?.queued,
          "the dispatch's entry id is not the id its entry had while queued"
        );
        const earlier = firstWith.get(id);
        if (earlier !== undefined)
          yield violation(checkpoint, `the dispatch reuses the entry id of ${earlier}`, L10);
        firstWith.set(id, checkpoint);
      }
      // getEntryIdByDedupeKey names the entry that later dispatches under that id.
      for (const [index, step] of expected.steps.entries()) {
        if (step.op !== "add" || step.send.dedupeKey === undefined) continue;
        const checkpoint = entryCheckpoint(index, plan.steps[index]);
        const read = returnedAt(observations, checkpoint);
        const holder = step.keyHolder;
        if (holder === undefined) {
          yield differs(checkpoint, L10, read, undefined, "no entry holds the key, yet one is named");
          continue;
        }
        const observed = holding(seen, holder);
        if (observed !== undefined)
          yield differs(
            checkpoint,
            L10,
            read,
            observed.identity?.entryId,
            `the id read for ${holder.token}'s key is not the id its dispatch carries`
          );
        else if (typeof read !== "string")
          yield violation(checkpoint, `no entry id is read for ${holder.token}'s key`, L10);
      }
    })()
  );
}

function checkPartialCorrelation(
  plan: Plan,
  observations: Observations,
  expected: Expected
): Verdict {
  const seen = seenDispatches(plan, observations);
  return firstOf(
    (function* () {
      yield thrown(observations);
      for (const predicted of predictedDispatches(expected))
        if (predicted.sends.some(isPartial)) yield sameDispatch(seen, predicted, L11);
      for (const [index, step] of expected.steps.entries())
        if (step.op === "remove turn" && step.partialHandles?.includes(step.handle) === true) {
          const checkpoint = stepCheckpoint(index, plan.steps[index]);
          yield differs(
            checkpoint,
            L11,
            returnedAt(observations, checkpoint),
            step.returned,
            "removeWorkspaceTurn took metadata that names no correlation"
          );
        }
    })()
  );
}

// ---------------------------------------------------------------------------------------------
// Reach: the states each law needs, read off the plan and the model.
// ---------------------------------------------------------------------------------------------

const metaIn = (send: Send): Meta | undefined => send.options?.muxMetadata;
/** Metadata the transcript or a card reads off one row: a display command or a question's answer. */
const hasDisplayMeta = (send: Send): boolean =>
  typeof metaIn(send)?.rawCommand === "string" || metaIn(send)?.askUserQuestionAnswer !== undefined;
const typedBy = (send: Send): string[] =>
  authorOf(send) === "user" ? kindOf(send).typed(send.index) : [];

function statesOf(expected: Expected): Set<string> {
  const states = new Set<string>();
  const enter = (state: string, when: boolean) => {
    if (when) states.add(state);
  };
  const adds = expected.steps.flatMap((step) => (step.op === "add" ? [step] : []));
  for (const [at, step] of adds.entries()) {
    const { send, tail } = step;
    enter("a blank send", step.refused === "empty");
    enter("a queued key refused", step.refused === "key");
    enter("a re-send of queued ids", step.ids === "fully queued");
    enter(
      "a re-send under another digest",
      step.ids === "overlap" && idsOf(send).some((x) => x.digest.endsWith("x"))
    );
    enter(
      "a re-send partly queued",
      step.ids === "overlap" && idsOf(send).some((x) => x.id.endsWith(".new"))
    );
    if (step.refused !== undefined) continue;
    enter("a promoted send passes queued work", step.placed === "promoted");
    enter(
      "a promoted send stays last",
      step.placed === "last" &&
        send.internal.promoteAheadOfHiddenTurnEnd === true &&
        (send.options?.queueDispatchMode ?? "tool-end") === "tool-end"
    );
    enter(
      "a send with no internal options",
      Object.keys(send.internal).length === 0 && send.hooks.length === 0
    );
    enter("a keyed send's entry read while queued", step.keyHolder !== undefined);
    const meta = metaIn(send);
    if (meta?.type === "workspace-turn-task" && correlationIdsOf(meta) === undefined) {
      const present = CORRELATION_IDS.filter((field) => field in meta);
      enter("a correlation with only its type tag", present.length === 0);
      for (const field of CORRELATION_IDS) {
        enter(`a correlation without ${field}`, present.length > 0 && !present.includes(field));
        enter(`a correlation with a non-string ${field}`, present.includes(field) && typeof meta[field] !== "string");
      }
    }
    // F7: a keyed send next to an unkeyed one of its author, later taken by prefix removal.
    const next = adds[at + 1];
    const besideUnkeyed =
      send.dedupeKey !== undefined &&
      ((tail !== undefined &&
        tail.author === authorOf(send) &&
        !tail.sealed &&
        tail.first.dedupeKey === undefined) ||
        (next?.refused === undefined &&
          next?.tail?.first === send &&
          next.send.dedupeKey === undefined &&
          !kindOf(next.send).turnBound));
    enter(
      "a keyed send beside an unkeyed one taken by prefix",
      besideUnkeyed &&
        expected.steps.some(
          (removal) => removal.op === "remove prefix" && removal.removed.includes(send)
        )
    );
    if (tail === undefined || tail.author !== authorOf(send)) continue;
    const behind = tail.first;
    enter(
      "a user send behind a queued /compact",
      isCompaction(behind) && authorOf(send) === "user"
    );
    enter(
      "a plain send behind a turn-bound send",
      kindOf(behind).turnBound && !kindOf(send).turnBound
    );
    enter("a turn-bound send behind a plain send", !tail.sealed && kindOf(send).turnBound);
    enter(
      "typed text behind a display-metadata send",
      hasDisplayMeta(behind) && !isCompaction(behind) && typedBy(send).length > 0
    );
    enter(
      "a display-metadata send behind typed text",
      hasDisplayMeta(send) && !isCompaction(send) && !tail.sealed && typedBy(behind).length > 0
    );
  }
  for (const step of expected.steps) {
    if (step.op === "send now") enter("send now moves a user entry", step.moved);
    if (step.op === "send now")
      enter("send now with a user entry at the head", step.returned && !step.moved);
    if (step.op === "remove prefix") {
      enter("a prefix removal hands back callbacks", step.returned.callbacks.length > 0);
      enter("an empty prefix with keyed sends queued", step.prefix === "" && step.keyed > 0);
    }
    if (step.op === "remove turn") {
      enter(
        "an empty handle with a turn queued under it",
        step.handle === "" && step.handles?.includes("") === true
      );
      enter(
        "a remove turn whose handle a partial correlation names",
        step.partialHandles?.includes(step.handle ?? "") === true
      );
    }
    if (step.op === "card") enter("the card toggle moves a user entry", step.moved);
    if (step.op === "dequeue")
      enter(step.predicted ? "a dispatch mid-history" : "a dequeue of the empty queue", true);
    if (step.op === "remove turn") enter("a workspace turn removed", step.returned !== null);
    if (step.op === "remove head") enter("the head removed", step.returned !== null);
    if (step.op === "clear") enter("a queue cleared", step.removed.length > 0);
    if (step.op === "restore") {
      enter(
        "a Stop restore of a batch",
        step.restore.held.some((held) => String(held.message).includes("\n"))
      );
      enter(
        "a Stop restore of a one-shot",
        step.restore.inputs.some((input) => String(input.text).startsWith("/opus+high"))
      );
      enter(
        "a Stop restore of a /compact with a follow-up",
        step.restore.inputs.some((input) => String(input.text).startsWith("/compact\n"))
      );
      enter(
        "a Stop restore of a workflow result",
        step.restored.flat().some((send) => metaIn(send)?.type === "workflow-result")
      );
      enter(
        "a Stop restore of an entry without text",
        step.restored.length > 1 &&
          step.restored.some((sends) => sends.every((send) => textOf(send).length === 0))
      );
      enter(
        "a Stop restore of a review without text",
        step.restored.some(
          (sends) =>
            sends.length > 1 &&
            sends.some((send) => textOf(send).length > 0 && authoredOf(send).length === 0)
        )
      );
    }
  }
  enter("two entries dispatched", predictedDispatches(expected).length > 1);
  for (const predicted of predictedDispatches(expected)) {
    const { sends } = predicted;
    enter("a continuation stripped by a reorder", predicted.stripped);
    if (sends.length < 2) continue;
    enter("a partial correlation in a batch", sends.some(isPartial));
    enter(
      "a batch with empty prompt refs",
      sends.some((send) => (metaIn(send)?.mcpPromptRefs as unknown[] | undefined)?.length === 0)
    );
    enter(
      "a batch with one send's cancel state",
      sends.some((send) => send.hooks.includes("cancelState")) &&
        !sends.every((send) => send.hooks.includes("cancelState"))
    );
    enter(
      "a batch with empty pre-turn rows",
      sends.some((send) => send.internal.preTurnMessages?.length === 0)
    );
    const flags = (pick: (send: Send) => boolean) => new Set(sends.map(pick)).size;
    enter(
      "a backend batch of mixed provenance",
      authorOf(sends[0]) === "backend" &&
        (flags((send) => send.internal.synthetic === true) > 1 ||
          flags((send) => send.internal.agentInitiated === true) > 1)
    );
    enter(
      "a batch with a later send's reviews",
      sends.slice(1).some((send) => reviewsOf(metaIn(send)).length > 0)
    );
    enter(
      "a batch of both boundaries",
      new Set(sends.map((send) => send.options?.queueDispatchMode ?? "tool-end")).size === 2
    );
    enter(
      "a batch whose first send has no metadata",
      metaIn(sends[0]) === undefined && sends.some((send) => metaIn(send) !== undefined)
    );
    enter(
      "a pause then a steer",
      sends.findIndex((send) => send.options?.goalInterventionPolicy === "pause") <
        sends.findLastIndex((send) => send.options?.goalInterventionPolicy === "steer") &&
        sends.some((send) => send.options?.goalInterventionPolicy === "pause")
    );
  }
  return states;
}

/** The states of `names` that the history entered. */
const reachedOf =
  (names: readonly string[]) =>
  (_plan: Plan, _trace: unknown, expected: Expected): string[] => {
    const states = statesOf(expected);
    return names.filter((name) => states.has(name));
  };

// Constructed histories: the boundary cases first, then the generated history's own operations.
const addOf = (kind: string, extra: Partial<Omit<AddOp, "op" | "kind">> = {}): AddOp => ({
  op: "add",
  kind: kindNamed(kind),
  mode: 0,
  ids: 0,
  ref: 0,
  key: 0,
  slot: 0,
  promote: false,
  ...extra,
});
const opsFirst = (base: History, ...ops: Op[]): History => ({
  ops: [...ops, ...base.ops].slice(0, MAX_OPS),
});
const constructedOf = (name: string, enters: readonly string[], ...ops: Op[]) => ({
  name,
  enters,
  build: (base: History): History => opsFirst(base, ...ops),
});
const DEQUEUE: Op = { op: "dequeue" };
const RESTORE: Op = { op: "restore" };

const TURN_BOUND = KINDS.filter((kind) => kind.turnBound);
const USER_SENDS = KINDS.filter((kind) => kind.author === "user" && !isBlank(kind));
const plainOf = (kind: Kind): string => (kind.author === "user" ? "plain" : "hidden");

/** Replace one observation's recorded result. */
const corruptAt = (
  trace: Observations,
  checkpoint: string,
  change: (returned: Record<string, unknown>) => unknown
) =>
  trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? {
          ...observation,
          value: {
            returned: change((observation.value as { returned: Record<string, unknown> }).returned),
          },
        }
      : observation
  );
/** Change the recorded dispatch at a checkpoint. */
const corruptDispatch = (
  trace: Observations,
  checkpoint: string,
  change: (dispatch: DispatchData) => DispatchData
) =>
  corruptAt(trace, checkpoint, (returned) => ({
    ...returned,
    dispatch: change(returned.dispatch as DispatchData),
  }));

const histories = (states: readonly string[], constructed: ReturnType<typeof constructedOf>[]) => ({
  arbitrary: historyArb,
  runs: 100,
  fixedSeeds: [1],
  states,
  constructed,
});

oracleProperty({
  id: "message-queue-every-send-once",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
    "src/node/services/messageQueue.ts#MessageQueue.prioritizeNextUserEntry",
    "src/node/services/messageQueue.ts#MessageQueue.setVisibleQueueDispatchMode",
  ],
  law: {
    statement:
      "For every history, the texts and attachments of the accepted sends reach the dispatches exactly once, minus the sends an explicit removal took out. User sends keep the order the user sent them; backend sends keep FIFO order except where a stated reorder moves them (Send now, the queued card's boundary toggle, a promoted tool-end send). An add queues its send unless it has no text and no file, or addOnce already holds its key.",
    authority: `${DOCBLOCK} dequeueNext: "Later entries stay queued and dispatch on subsequent drains (FIFO)". Promotion "never ahead of a user-authored entry" (promotedToolEndInsertIndex); prioritizeNextUserEntry: "Move the oldest user-authored entry to the head"; setVisibleQueueDispatchMode: "Keep those entries together at the FIFO head". addInternal: "Reject if both text and file parts are empty"; addOnce: "Returns true if the message was queued"; hasDedupeKey: "Keys release when their entry dispatches or the queue is cleared".`,
    limits:
      "Withdrawn entries (an aborted cancel signal or a stale admission probe) are not generated: they dispatch as the code does. Task-attempt tokens and compaction admission captures are not generated.",
  },
  histories: histories(
    [
      "send now moves a user entry",
      "the card toggle moves a user entry",
      "a promoted send passes queued work",
      "a dispatch mid-history",
      "a blank send",
      "a queued key refused",
    ],
    [
      constructedOf(
        "send now past hidden work",
        ["send now moves a user entry"],
        addOf("hidden"),
        addOf("plain"),
        addOf("hidden"),
        addOf("with a file"),
        { op: "send now" }
      ),
      constructedOf(
        "the card toggle past hidden turn-end work",
        ["the card toggle moves a user entry"],
        addOf("hidden", { mode: 2 }),
        addOf("plain", { mode: 2 }),
        addOf("bash wake"),
        addOf("plain"),
        { op: "card", mode: 0 }
      ),
      constructedOf(
        "a promoted report past hidden turn-end work",
        ["a promoted send passes queued work"],
        addOf("plain", { mode: 2 }),
        addOf("hidden", { mode: 2 }),
        addOf("acceptance callback", { mode: 1, promote: true })
      ),
      constructedOf(
        "a promoted report behind hidden tool-end work",
        ["a promoted send passes queued work"],
        addOf("cancel signal", { mode: 1 }),
        addOf("hidden", { mode: 2 }),
        addOf("cancel callback", { promote: true })
      ),
      constructedOf(
        "a dispatch between two sends",
        ["a dispatch mid-history"],
        addOf("plain"),
        DEQUEUE,
        addOf("plain"),
        addOf("hidden")
      ),
      constructedOf(
        "a blank send between two sends",
        ["a blank send"],
        addOf("plain"),
        addOf("blank"),
        addOf("plain")
      ),
      constructedOf(
        "a blank send with an empty file list",
        ["a blank send"],
        addOf("plain"),
        addOf("blank with an empty file list"),
        addOf("plain")
      ),
      constructedOf(
        "a key refused while queued and taken after its dispatch",
        ["a queued key refused"],
        addOf("hidden", { key: 1 }),
        addOf("hidden", { key: 1 }),
        DEQUEUE,
        addOf("hidden", { key: 1 })
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "send now moves a user entry",
    "the card toggle moves a user entry",
    "a promoted send passes queued work",
    "a dispatch mid-history",
    "a blank send",
    "a queued key refused",
  ]),
  model: predict,
  driver: drive,
  check: checkOrder,
  calibrations: [
    {
      name: "the drain dispatches its entries in reverse",
      law: L1,
      history: { constructed: "send now past hidden work" },
      corrupt: (trace) => {
        const drained = trace.filter((observation) => observation.checkpoint.startsWith("drain "));
        const values = drained.map((observation) => observation.value).reverse();
        return trace.map((observation) =>
          observation.checkpoint.startsWith("drain ")
            ? { ...observation, value: values[drained.indexOf(observation)] }
            : observation
        );
      },
    },
  ],
});

oracleProperty({
  id: "message-queue-turn-bound-sends-own-their-turn",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
    "src/node/services/messageQueue.ts#MessageQueue.prioritizeNextUserEntry",
    "src/node/services/messageQueue.ts#MessageQueue.setVisibleQueueDispatchMode",
  ],
  law: {
    statement:
      "For every send of a turn-bound kind, its metadata, callbacks and correlation reach exactly one dispatch, and that dispatch holds only its text and attachments. The turn-bound kinds are a /compact, a model one-shot, a workflow result, a question answer, an agent skill, MCP prompt and inline skill refs, plan-review feedback, an ACP prompt, a held re-send, a send with an acceptance, cancel or pre-stream-failure callback or a cancel signal, a workspace turn, goal and task-turn provenance, pre-turn rows, an admission probe, the on-send compaction and prompt-hook opt-outs, a dedupe key, and ids that overlap queued ids. A continuation that a stated reorder puts behind an unrelated entry dispatches with its correlation and its correlation callbacks stripped, keeping only its peer attribution.",
    authority: `${SEAL_LIST} ${DOCBLOCK} revalidateWorkspaceTurnCorrelations: "Clear the correlation callbacks with the metadata so the stale report cannot settle the superseded workspace turn". Test "never batches a user message into a sealed workspace-turn entry" (messageQueue.test.ts). ${D1} ${D2} ${D4}`,
    limits: "Task-attempt tokens are not generated. Withdrawn entries are not generated.",
  },
  histories: histories(
    [
      "a plain send behind a turn-bound send",
      "a turn-bound send behind a plain send",
      "a continuation stripped by a reorder",
      "send now with a user entry at the head",
      "a promoted send stays last",
      "a promoted send passes queued work",
    ],
    [
      ...TURN_BOUND.map((kind) =>
        constructedOf(
          `${kind.name} between two plain sends`,
          ["a plain send behind a turn-bound send", "a turn-bound send behind a plain send"],
          addOf(plainOf(kind)),
          addOf(kind.name),
          addOf(plainOf(kind)),
          DEQUEUE,
          DEQUEUE,
          DEQUEUE
        )
      ),
      constructedOf(
        "a continuation overtaken by send now",
        ["a continuation stripped by a reorder"],
        addOf("workspace turn continuation"),
        addOf("plain"),
        { op: "send now" },
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a peer continuation overtaken by the card toggle",
        ["a continuation stripped by a reorder"],
        addOf("peer continuation"),
        addOf("plain"),
        { op: "card", mode: 1 },
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a continuation behind another turn's report",
        ["a continuation stripped by a reorder"],
        addOf("workspace turn", { slot: 1 }),
        addOf("workspace turn continuation"),
        addOf("plain"),
        { op: "send now" },
        DEQUEUE,
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a promoted continuation ahead of its own turn",
        ["a plain send behind a turn-bound send"],
        addOf("workspace turn", { mode: 2 }),
        addOf("workspace turn continuation", { mode: 1, promote: true }),
        addOf("hidden"),
        DEQUEUE,
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "send now with the user entry already at the head",
        ["send now with a user entry at the head"],
        addOf("plain"),
        addOf("workspace turn continuation"),
        { op: "send now" },
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a promoted continuation stays last behind a user send",
        ["a promoted send stays last"],
        addOf("plain"),
        addOf("workspace turn continuation", { mode: 1, promote: true }),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a promoted report overtakes a turn-end continuation",
        ["a continuation stripped by a reorder"],
        addOf("workspace turn continuation", { mode: 2 }),
        addOf("acceptance callback", { mode: 1, promote: true }),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a stripped continuation reordered again",
        ["a continuation stripped by a reorder"],
        addOf("workspace turn continuation"),
        addOf("plain"),
        { op: "send now" },
        { op: "card", mode: 0 },
        DEQUEUE,
        DEQUEUE
      ),
      // A promoted continuation of the head's turn passes a continuation whose correlation differs
      // from it in one id (slot 1: the handle, slot 3: the turn, slot 4 against slot 1: the owner).
      ...[
        ["the handle", 0, 1],
        ["the turn", 0, 3],
        ["the owner", 1, 4],
      ].map(([id, own, other]) =>
        constructedOf(
          `a promoted continuation passes one whose ${String(id)} differs`,
          ["a continuation stripped by a reorder"],
          addOf("workspace turn", { mode: 1, slot: Number(own) }),
          addOf("workspace turn continuation", { mode: 2, slot: Number(other) }),
          addOf("workspace turn continuation", { mode: 1, slot: Number(own), promote: true }),
          DEQUEUE,
          DEQUEUE,
          DEQUEUE
        )
      ),
      constructedOf(
        "a promoted continuation passes one of the same turn",
        ["a promoted send passes queued work"],
        addOf("workspace turn without callbacks", { mode: 1 }),
        addOf("workspace turn continuation", { mode: 2 }),
        addOf("peer continuation", { mode: 1, promote: true }),
        DEQUEUE,
        DEQUEUE,
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "a plain send behind a turn-bound send",
    "a turn-bound send behind a plain send",
    "a continuation stripped by a reorder",
    "send now with a user entry at the head",
    "a promoted send stays last",
    "a promoted send passes queued work",
  ]),
  model: predict,
  driver: drive,
  check: checkTurnBound,
  calibrations: [
    {
      name: "a later text joins the agent skill's dispatch",
      law: L2,
      history: { constructed: "agent skill between two plain sends" },
      corrupt: (trace) =>
        corruptDispatch(trace, "step 4 dequeue", (dispatch) => ({
          ...dispatch,
          message: `${dispatch.message}\n<t9>`,
        })),
    },
  ],
});

oracleProperty({
  id: "message-queue-a-batch-carries-every-send",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every batch of plain sends (sends of one author that join the newest open entry), the dispatch carries the texts joined by a line break, every file in order, the first send's metadata (the first that has any) with every later send's review notes appended in order, the latest send's options, and tool-end if any send asked for it. A pause of goal work in any send stays; otherwise the latest goal policy wins.",
    authority: `${DOCBLOCK} recordAddMetadata: "Preserve the first muxMetadata per entry"; "A later add's reviews still go to batchedReviews"; metadataWithBatchedReviews: "the transcript row shows review blocks from muxMetadata.reviews"; addInternal: "tool-end is sticky within an entry" and "Explicit pause is sticky within an entry (a batched steer must not unpause)".`,
    limits: "Hook-rewritten text is out of scope. Goal timing (enqueuedAtMs) is not judged.",
  },
  histories: histories(
    [
      "a batch with a later send's reviews",
      "a batch of both boundaries",
      "a batch whose first send has no metadata",
      "a pause then a steer",
      "a batch with empty prompt refs",
      "a batch with one send's cancel state",
      "a batch with empty pre-turn rows",
      "a backend batch of mixed provenance",
    ],
    [
      constructedOf(
        "a batch with two later reviews",
        ["a batch with a later send's reviews"],
        addOf("plain"),
        addOf("with a review"),
        addOf("with a file"),
        addOf("with a review"),
        DEQUEUE
      ),
      constructedOf(
        "a turn-end send then a tool-end send",
        ["a batch of both boundaries"],
        addOf("plain", { mode: 2 }),
        addOf("with a file", { mode: 1 }),
        DEQUEUE,
        addOf("plain", { mode: 2 }),
        addOf("plain", { mode: 2 }),
        DEQUEUE
      ),
      constructedOf(
        "a send with no options heads a batch",
        ["a batch whose first send has no metadata"],
        addOf("bare"),
        addOf("with a review"),
        addOf("bare"),
        DEQUEUE
      ),
      constructedOf(
        "a hidden send with no options heads a hidden batch",
        ["a batch whose first send has no metadata"],
        addOf("hidden without options"),
        addOf("hidden with metadata"),
        addOf("hidden"),
        DEQUEUE
      ),
      constructedOf(
        "a pause then a steer",
        ["a pause then a steer"],
        addOf("goal pause"),
        addOf("goal steer"),
        DEQUEUE,
        addOf("goal steer"),
        addOf("plain"),
        DEQUEUE
      ),
      constructedOf(
        "a file-only send heads a batch",
        ["a batch with a later send's reviews"],
        addOf("file only"),
        addOf("with a review"),
        addOf("automatic user"),
        DEQUEUE,
        addOf("plain"),
        addOf("hidden")
      ),
      constructedOf(
        "two reviewed sends",
        ["a batch with a later send's reviews"],
        addOf("with a review"),
        addOf("with a review"),
        DEQUEUE
      ),
      constructedOf(
        "a send with empty refs between plain sends",
        ["a batch with empty prompt refs"],
        addOf("plain"),
        addOf("empty refs"),
        addOf("plain"),
        DEQUEUE
      ),
      constructedOf(
        "a cancel state then a hidden send",
        ["a batch with one send's cancel state"],
        addOf("cancel state only"),
        addOf("hidden"),
        DEQUEUE
      ),
      constructedOf(
        "empty pre-turn rows around a hidden send",
        ["a batch with empty pre-turn rows"],
        addOf("empty pre-turn rows"),
        addOf("hidden"),
        addOf("empty pre-turn rows"),
        DEQUEUE
      ),
      constructedOf(
        "synthetic and agent-initiated sends behind a user send",
        ["a backend batch of mixed provenance"],
        addOf("plain"),
        addOf("synthetic only"),
        addOf("agent-initiated only"),
        addOf("hidden"),
        DEQUEUE,
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "a batch with a later send's reviews",
    "a batch of both boundaries",
    "a batch whose first send has no metadata",
    "a pause then a steer",
    "a batch with empty prompt refs",
    "a batch with one send's cancel state",
    "a batch with empty pre-turn rows",
    "a backend batch of mixed provenance",
  ]),
  model: predict,
  driver: drive,
  check: checkBatch,
  calibrations: [
    {
      name: "the batch drops a later send's review",
      law: L3,
      history: { constructed: "a batch with two later reviews" },
      corrupt: (trace) =>
        corruptDispatch(trace, "step 4 dequeue", (dispatch) => ({
          ...dispatch,
          options: {
            ...dispatch.options,
            muxMetadata: { ...(dispatch.options?.muxMetadata as Meta), reviews: [] },
          },
        })),
    },
  ],
});

oracleProperty({
  id: "message-queue-the-transcript-shows-what-was-sent",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every dispatch, the transcript bubble built from its row shows every text the user typed in it, and the row is hidden only when it holds no typed text.",
    authority:
      'QueueEntry: special sends start their own entry "so their metadata/callbacks stay attached to exactly one dispatch"; workspaceService.ts sendMessage named the harm when it guarded the heartbeat (origin/main 829545ec4): a message queued behind it "would dispatch tagged (and displayed) as a heartbeat". ' +
      D2,
    limits:
      "The renderer (displayedMessageBuilder.ts buildDisplayedMessagesForMessage, and the hiding of workflow-result rows) is read, not owned. Hook-rewritten text is out of scope.",
  },
  histories: histories(
    ["typed text behind a display-metadata send", "a display-metadata send behind typed text"],
    [
      constructedOf(
        "typed text behind a one-shot",
        ["typed text behind a display-metadata send"],
        addOf("model one-shot"),
        addOf("plain"),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a one-shot behind typed text",
        ["a display-metadata send behind typed text"],
        addOf("plain"),
        addOf("model one-shot"),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "typed text behind a workflow result",
        ["typed text behind a display-metadata send"],
        addOf("workflow result"),
        addOf("with a review"),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "a workflow result behind typed text",
        ["a display-metadata send behind typed text"],
        addOf("plain"),
        addOf("workflow result"),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "an answer behind typed text",
        ["a display-metadata send behind typed text"],
        addOf("with a file"),
        addOf("question answer"),
        DEQUEUE,
        DEQUEUE
      ),
      constructedOf(
        "typed text behind an agent skill",
        ["typed text behind a display-metadata send"],
        addOf("agent skill"),
        addOf("plain"),
        DEQUEUE,
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "typed text behind a display-metadata send",
    "a display-metadata send behind typed text",
  ]),
  model: predict,
  driver: drive,
  check: checkTranscript,
  calibrations: [
    {
      name: "the bubble shows only the one-shot's command",
      law: L4,
      history: { constructed: "typed text behind a one-shot" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint.endsWith("dequeue")
            ? {
                ...observation,
                value: {
                  returned: {
                    ...(observation.value as { returned: Meta }).returned,
                    bubble: { hidden: false, content: "/opus+high <t0>" },
                  },
                },
              }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "message-queue-a-queued-compact-runs-as-a-compaction",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every queued /compact and every send after it, the compaction's dispatch carries only its own text and the compaction's own options (agent compact, tools disabled, its model and output cap) and metadata; a send typed behind it dispatches next, as its own turn.",
    authority: `compactionOptions.ts applyCompactionOverrides ("Disable all tools during compaction"), whose options agentSession.ts rebuilds for a compaction-request row on a startup retry. ${D1}`,
    limits: "Compaction admission (the frontier captures that dequeueNext folds) is not generated.",
  },
  histories: histories(
    ["a user send behind a queued /compact"],
    [
      ...USER_SENDS.filter(
        (kind) => !isCompaction({ options: kind.build(0, 0).options } as Send)
      ).map((kind) =>
        constructedOf(
          `${kind.name} behind a /compact`,
          ["a user send behind a queued /compact"],
          addOf("/compact"),
          addOf(kind.name),
          DEQUEUE,
          DEQUEUE
        )
      ),
      constructedOf(
        "a /compact with a follow-up then a review",
        ["a user send behind a queued /compact"],
        addOf("/compact with a follow-up"),
        addOf("with a review"),
        addOf("/compact"),
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf(["a user send behind a queued /compact"]),
  model: predict,
  driver: drive,
  check: checkCompaction,
  calibrations: [
    {
      name: "the compaction runs as exec",
      law: L5,
      history: { constructed: "plain behind a /compact" },
      corrupt: (trace) =>
        corruptDispatch(trace, "step 2 dequeue", (dispatch) => ({
          ...dispatch,
          options: { ...dispatch.options, agentId: "exec" },
        })),
    },
  ],
});

oracleProperty({
  id: "message-queue-stop-gives-back-what-dispatch-would-send",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.getInputForRestore",
    "src/node/services/messageQueue.ts#MessageQueue.getInputsForRestore",
    "src/node/services/messageQueue.ts#MessageQueue.getRestorableManualSends",
  ],
  law: {
    statement:
      "For every queue, each held send equals its entry's dispatch (message, options without the queue boundary, metadata, attachments, send ids). The composer restore holds every typed text, attachment and review note of the user's manual entries, once and in order, with a /compact restored as its command and a lone agent skill or model one-shot as its typed command.",
    authority: `getRestorableManualSends: "for the same entries and at the same moment as getInputForRestore"; manualSend: "The send an entry holds, as dequeueNext would send it"; QueueEntry.authoredMessages: "the text the user authored"; the class docblock: an entry whose send has a typed command "shows that command, and Stop restores it"; test "holds one send per restorable manual entry, equal to what the drain would send" (messageQueue.test.ts). ${D3}`,
    limits: "Task-stale entries (getTaskStaleManualSends) and withdrawn entries are not generated.",
  },
  histories: histories(
    [
      "a Stop restore of a batch",
      "a Stop restore of a one-shot",
      "a Stop restore of a /compact with a follow-up",
      "a Stop restore of a workflow result",
      "a Stop restore of an entry without text",
      "a Stop restore of a review without text",
    ],
    [
      constructedOf(
        "Stop with a lone one-shot",
        ["a Stop restore of a one-shot"],
        addOf("model one-shot"),
        RESTORE
      ),
      constructedOf(
        "Stop with a batch",
        ["a Stop restore of a batch"],
        addOf("plain"),
        addOf("with a review"),
        addOf("goal pause"),
        addOf("with a file"),
        RESTORE
      ),
      constructedOf(
        "Stop with a /compact follow-up and a typed send",
        ["a Stop restore of a /compact with a follow-up"],
        addOf("/compact with a follow-up"),
        addOf("with a review"),
        addOf("hidden"),
        RESTORE
      ),
      constructedOf(
        "Stop with an agent skill, a file only and a one-shot",
        ["a Stop restore of a one-shot"],
        addOf("agent skill"),
        addOf("file only"),
        addOf("model one-shot"),
        addOf("automatic user"),
        RESTORE
      ),
      constructedOf(
        "Stop with a workflow result",
        ["a Stop restore of a workflow result"],
        addOf("workflow result"),
        RESTORE
      ),
      constructedOf(
        "Stop with a file only and an agent skill",
        ["a Stop restore of an entry without text"],
        addOf("file only"),
        addOf("agent skill"),
        RESTORE
      ),
      constructedOf(
        "Stop with a plain send and a review only",
        ["a Stop restore of a review without text"],
        addOf("plain"),
        addOf("review only"),
        RESTORE
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "a Stop restore of a batch",
    "a Stop restore of a one-shot",
    "a Stop restore of a /compact with a follow-up",
    "a Stop restore of a workflow result",
    "a Stop restore of an entry without text",
    "a Stop restore of a review without text",
  ]),
  model: predict,
  driver: drive,
  check: checkRestore,
  calibrations: [
    {
      name: "the held send keeps the first send's model",
      law: L6,
      history: { constructed: "Stop with a batch" },
      corrupt: (trace) =>
        corruptAt(trace, "step 4 restore", (returned) => ({
          ...returned,
          held: (returned.held as Meta[]).map((held) => ({
            ...held,
            options: { ...(held.options as Meta), model: "anthropic:other" },
          })),
        })),
    },
  ],
});

oracleProperty({
  id: "message-queue-a-send-id-queues-once",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every add whose send ids are all queued under the same digests, the add returns false and no dispatch changes. Any other add that shares an id with a queued send dispatches alone.",
    authority:
      'addInternal: "An id already queued is not queued twice ... Any other overlap with queued ids (another payload, or a re-send that is only partly queued) is queued on its own, never batched into a row with the other copy".',
    limits:
      "Ids of a dispatched entry are no longer queued; the session's publication check is not modeled.",
  },
  histories: histories(
    ["a re-send of queued ids", "a re-send under another digest", "a re-send partly queued"],
    [
      constructedOf(
        "a re-send of a queued send",
        ["a re-send of queued ids"],
        addOf("plain"),
        addOf("plain", { ids: 2 }),
        addOf("plain"),
        DEQUEUE,
        addOf("plain", { ids: 2 })
      ),
      constructedOf(
        "a re-send under another digest",
        ["a re-send under another digest"],
        addOf("plain"),
        addOf("plain", { ids: 3 }),
        addOf("plain")
      ),
      constructedOf(
        "a held batch re-sent while part of it is queued",
        ["a re-send partly queued"],
        addOf("held re-send"),
        addOf("plain", { ids: 4 }),
        addOf("plain")
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "a re-send of queued ids",
    "a re-send under another digest",
    "a re-send partly queued",
  ]),
  model: predict,
  driver: drive,
  check: checkSendIds,
  calibrations: [
    {
      name: "the re-send is queued a second time",
      law: L7,
      history: { constructed: "a re-send of a queued send" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "step 1 add"
            ? { ...observation, value: { returned: true } }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "message-queue-removal-takes-only-its-own",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.removeWorkspaceTurn",
    "src/node/services/messageQueue.ts#MessageQueue.removeEntry",
    "src/node/services/messageQueue.ts#MessageQueue.removeByDedupeKeyPrefix",
    "src/node/services/messageQueue.ts#MessageQueue.clear",
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every removal (removeWorkspaceTurn, removeEntry, removeByDedupeKeyPrefix, clear), the removal returns the removed entry's callbacks and count, the remaining dispatches and Stop restores are what the model predicts for the remaining sends, and no removed send's text, attachment, review note, metadata or options remains. A keyed send is sealed, so prefix removal takes whole entries.",
    authority: `removeWorkspaceTurn: "Remove only the entry pinned to this workspace-turn handle, leaving unrelated queued messages intact"; removeEntry: "Remove exactly the queued entry identified by a peekNext capture"; removeByDedupeKeyPrefix: "A keyed add owns its entry, so each match removes exactly that send". ${D4}`,
    limits: "Task-attempt tokens (disposed on removal) are not generated.",
  },
  histories: histories(
    [
      "a keyed send beside an unkeyed one taken by prefix",
      "a workspace turn removed",
      "the head removed",
      "a queue cleared",
      "a prefix removal hands back callbacks",
      "an empty prefix with keyed sends queued",
      "an empty handle with a turn queued under it",
    ],
    [
      constructedOf(
        "a keyed send then an unkeyed send with a file, then prefix removal",
        ["a keyed send beside an unkeyed one taken by prefix"],
        addOf("plain", { key: 1 }),
        addOf("with a file"),
        { op: "remove prefix", prefix: 0 },
        RESTORE
      ),
      constructedOf(
        "an unkeyed send with a file then a keyed send, then prefix removal",
        ["a keyed send beside an unkeyed one taken by prefix"],
        addOf("with a file"),
        addOf("with a review", { key: 1 }),
        { op: "remove prefix", prefix: 2 },
        RESTORE
      ),
      constructedOf(
        "a workspace turn removed between user sends",
        ["a workspace turn removed"],
        addOf("plain"),
        addOf("workspace turn"),
        addOf("workspace turn continuation", { slot: 1 }),
        { op: "remove turn", ref: 0 },
        RESTORE
      ),
      constructedOf(
        "the head removed before a dispatch",
        ["the head removed"],
        addOf("cancel callback"),
        addOf("plain"),
        { op: "remove head" },
        { op: "remove dispatched" },
        DEQUEUE
      ),
      constructedOf(
        "a queue cleared, then refilled",
        ["a queue cleared"],
        addOf("plain"),
        addOf("bash wake"),
        { op: "clear" },
        addOf("plain", { ids: 2 })
      ),
      constructedOf(
        "keyed callbacks taken by prefix",
        ["a prefix removal hands back callbacks"],
        addOf("cancel callback", { key: 1 }),
        addOf("pre-stream failure callback", { key: 1, slot: 1 }),
        { op: "remove prefix", prefix: 0 },
        RESTORE
      ),
      constructedOf(
        "an empty prefix keeps keyed sends",
        ["an empty prefix with keyed sends queued"],
        addOf("hidden", { key: 1 }),
        addOf("plain", { key: 2 }),
        { op: "remove prefix", prefix: 3 },
        DEQUEUE
      ),
      constructedOf(
        "an empty handle keeps its turn",
        ["an empty handle with a turn queued under it"],
        addOf("workspace turn", { slot: 2 }),
        { op: "remove turn", ref: 3 },
        DEQUEUE
      ),
      constructedOf(
        "a pre-stream failure callback removed at the head",
        ["the head removed"],
        addOf("pre-stream failure callback"),
        addOf("plain"),
        { op: "remove head" },
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf([
    "a keyed send beside an unkeyed one taken by prefix",
    "a workspace turn removed",
    "the head removed",
    "a queue cleared",
    "a prefix removal hands back callbacks",
    "an empty prefix with keyed sends queued",
    "an empty handle with a turn queued under it",
  ]),
  model: predict,
  driver: drive,
  check: checkRemoval,
  calibrations: [
    {
      name: "the removed send's file stays in the restore",
      law: L8,
      history: {
        constructed: "an unkeyed send with a file then a keyed send, then prefix removal",
      },
      corrupt: (trace) =>
        corruptAt(trace, "step 3 restore", (returned) => ({
          ...returned,
          inputs: [...(returned.inputs as Meta[]), { text: "<t1>", sendIds: [] }],
        })),
    },
  ],
});

oracleProperty({
  id: "message-queue-no-throw",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
    "src/node/services/messageQueue.ts#MessageQueue.clear",
    "src/node/services/messageQueue.ts#MessageQueue.removeWorkspaceTurn",
    "src/node/services/messageQueue.ts#MessageQueue.removeEntry",
    "src/node/services/messageQueue.ts#MessageQueue.removeByDedupeKeyPrefix",
    "src/node/services/messageQueue.ts#MessageQueue.prioritizeNextUserEntry",
    "src/node/services/messageQueue.ts#MessageQueue.setVisibleQueueDispatchMode",
    "src/node/services/messageQueue.ts#MessageQueue.getInputForRestore",
    "src/node/services/messageQueue.ts#MessageQueue.getInputsForRestore",
    "src/node/services/messageQueue.ts#MessageQueue.getRestorableManualSends",
  ],
  law: {
    statement:
      'For every history, add and addOnce return a boolean and never throw, dequeueNext, the reorders, the removals and the restore reads never throw, and dequeueNext on an empty queue returns { message: "" }.',
    authority:
      'messageQueue.ts add: "Never throws"; dequeueNext returns `{ message: "" }` for an empty queue.',
    limits:
      "The grammar generates no task-attempt tokens, so refusedManualSend's asserts are out of reach.",
  },
  histories: histories(
    ["a dequeue of the empty queue", "a send with no internal options"],
    [
      constructedOf(
        "sends with no internal options, alone and in a batch",
        ["a send with no internal options"],
        addOf("bare"),
        DEQUEUE,
        addOf("bare"),
        addOf("bare"),
        addOf("plain"),
        DEQUEUE
      ),
      constructedOf(
        "every read of the empty queue",
        ["a dequeue of the empty queue"],
        DEQUEUE,
        RESTORE,
        { op: "remove head" },
        { op: "remove prefix", prefix: 3 },
        { op: "remove turn", ref: 3 },
        { op: "send now" },
        { op: "card", mode: 1 },
        { op: "clear" }
      ),
    ]
  ),
  resolve,
  reached: reachedOf(["a dequeue of the empty queue", "a send with no internal options"]),
  model: predict,
  driver: drive,
  check: checkNoThrow,
  calibrations: [
    {
      name: "a dequeue throws",
      law: L9,
      history: { constructed: "every read of the empty queue" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "step 0 dequeue"
            ? { ...observation, value: { threw: "Error: planted" } }
            : observation
        ),
    },
  ],
});

const PARTIAL_STATES = [
  "a correlation with only its type tag",
  ...CORRELATION_IDS.flatMap((field) => [
    `a correlation without ${field}`,
    `a correlation with a non-string ${field}`,
  ]),
];

oracleProperty({
  id: "message-queue-an-entry-keeps-its-identity",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
  ],
  law: {
    statement:
      "For every dispatch of a queued entry, dequeueNext's entryId is the id the entry had while it was queued (the id the head showed just before the dispatch, and the id getEntryIdByDedupeKey named for a keyed send's entry), and no two dispatches carry the same id.",
    authority: `${DELEGATED}: dequeueNext's entryId is the id the entry had while queued, distinct per entry. dequeueNext: "Identity of the dispatched entry (matches the queue-cut receipt keyed at cut time)"; getEntryIdByDedupeKey: "Identity of the queued entry holding this addOnce key, for the enqueuer's own bookkeeping".`,
    limits:
      "getNextQueueCutCandidate and getEntryIdByDedupeKey are read, not owned. The id's format is not judged.",
  },
  histories: histories(
    ["a keyed send's entry read while queued", "two entries dispatched"],
    [
      constructedOf(
        "a keyed send dispatched after a batch",
        ["a keyed send's entry read while queued", "two entries dispatched"],
        addOf("plain"),
        addOf("plain"),
        addOf("hidden", { key: 1 }),
        addOf("hidden", { key: 1 }),
        DEQUEUE,
        DEQUEUE
      ),
    ]
  ),
  resolve,
  reached: reachedOf(["a keyed send's entry read while queued", "two entries dispatched"]),
  model: predict,
  driver: drive,
  check: checkIdentity,
  calibrations: [
    {
      name: "two dispatches carry the same entry id",
      law: L10,
      history: { constructed: "a keyed send dispatched after a batch" },
      corrupt: (trace) => {
        const first = (
          trace.find((observation) => observation.checkpoint === "step 4 dequeue")?.value as {
            returned: Meta;
          }
        ).returned.identity;
        return corruptAt(trace, "step 5 dequeue", (returned) => ({
          ...returned,
          identity: first,
        }));
      },
    },
    {
      name: "the dequeued id differs from the id read by key",
      law: L10,
      history: { constructed: "a keyed send dispatched after a batch" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "step 2 add entry"
            ? { ...observation, value: { returned: "another-entry" } }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "message-queue-a-partial-correlation-is-no-turn",
  owns: [
    "src/node/services/messageQueue.ts#MessageQueue.add",
    "src/node/services/messageQueue.ts#MessageQueue.addOnce",
    "src/node/services/messageQueue.ts#MessageQueue.dequeueNext",
    "src/node/services/messageQueue.ts#MessageQueue.removeWorkspaceTurn",
  ],
  law: {
    statement:
      "For every send whose metadata has type workspace-turn-task but lacks a string taskHandleId, ownerWorkspaceId or turnId, the send carries no workspace-turn correlation: it batches as a plain send of its author, and removeWorkspaceTurn never takes it.",
    authority: `${DELEGATED}: workspace-turn-task metadata without string taskHandleId, ownerWorkspaceId and turnId is no correlation, and the defensive check stays because metadata can come back from persisted state. isWorkspaceTurnMetadata; AGENTS.md: "invalid persisted state ... is sanitized or filtered at load/request time".`,
    limits: "Only the three ids are judged; other fields of the metadata are passed through.",
  },
  histories: histories(
    [
      ...PARTIAL_STATES,
      "a partial correlation in a batch",
      "a remove turn whose handle a partial correlation names",
    ],
    Array.from({ length: 7 }, (_, slot) => {
      const meta = partialTurnMeta(slot);
      const enters = [
        ...PARTIAL_STATES.filter((state) =>
          statesOf(predict(resolve({ ops: [addOf("a partial correlation", { slot })] }))).has(
            state
          )
        ),
        "a partial correlation in a batch",
        ...(meta.taskHandleId === "h0"
          ? ["a remove turn whose handle a partial correlation names"]
          : []),
      ];
      return constructedOf(
        `a partial correlation (variant ${slot}) between hidden sends, then remove turn`,
        enters,
        addOf("hidden"),
        addOf("a partial correlation", { slot }),
        addOf("hidden"),
        { op: "remove turn", ref: 0 },
        DEQUEUE
      );
    })
  ),
  resolve,
  reached: reachedOf([
    ...PARTIAL_STATES,
    "a partial correlation in a batch",
    "a remove turn whose handle a partial correlation names",
  ]),
  model: predict,
  driver: drive,
  check: checkPartialCorrelation,
  calibrations: [
    {
      name: "a partial correlation dispatches alone",
      law: L11,
      history: { constructed: "a partial correlation (variant 1) between hidden sends, then remove turn" },
      corrupt: (trace) =>
        corruptDispatch(trace, "step 4 dequeue", (dispatch) => ({
          ...dispatch,
          message: dispatch.message.replace("\n<t2>", ""),
        })),
    },
    {
      name: "removeWorkspaceTurn takes the partial correlation",
      law: L11,
      history: { constructed: "a partial correlation (variant 1) between hidden sends, then remove turn" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "step 3 remove turn"
            ? { ...observation, value: { returned: {} } }
            : observation
        ),
    },
  ],
});

if (process.env.MQ_DEBUG) {
  const history = JSON.parse(process.env.MQ_DEBUG) as History;
  const plan = resolve(history);
  console.log("DEBUG model", JSON.stringify(predict(plan).drain.map((p) => p.data)));
  const seen: unknown[] = [];
  drive(plan, (checkpoint, value) => seen.push({ checkpoint, value }));
  console.log("DEBUG prod", JSON.stringify(seen));
}

if (process.env.MQ_CENSUS) {
  const checks: Record<string, typeof checkOrder> = {
    [L1]: checkOrder,
    [L2]: checkTurnBound,
    [L3]: checkBatch,
    [L4]: checkTranscript,
    [L5]: checkCompaction,
    [L6]: checkRestore,
    [L7]: checkSendIds,
    [L8]: checkRemoval,
    [L9]: checkNoThrow,
  };
  const sample = fc.sample(historyArb, { numRuns: Number(process.env.MQ_CENSUS), seed: 7 });
  const broken: Record<string, number> = {};
  let any = 0;
  const byFeature: Record<string, number> = {};
  const unexplained: string[] = [];
  for (const history of sample) {
    const plan = resolve(history);
    const expected = predict(plan);
    const trace: { checkpoint: string; value: unknown }[] = [];
    drive(plan, (checkpoint, value) => trace.push({ checkpoint, value }));
    let failed = false;
    for (const [law, check] of Object.entries(checks)) {
      const verdict = check(plan, trace, expected);
      if (verdict.kind === "violation") {
        broken[law] = (broken[law] ?? 0) + 1;
        failed = true;
      }
    }
    if (failed) {
      any += 1;
      const adds = expected.steps.flatMap((step) =>
        step.op === "add" && step.refused === undefined ? [step] : []
      );
      const step0 = (send: Send) => step0Overlap.has(send);
      const step0Overlap = new Set(
        expected.steps.flatMap((step) =>
          step.op === "add" && step.ids === "overlap" ? [step.send] : []
        )
      );
      const features = new Set<string>();
      // Which decided rule the history exercises: two same-author sends that the unchanged code
      // batches (it seals the turn-bound kinds but a /compact, a one-shot, an answer, a workflow
      // result and a keyed send) and the decisions keep apart.
      const isD2 = (send: Send) =>
        hasDisplayMeta(send) && !isCompaction(send) && metaIn(send)?.type !== "agent-skill";
      const oldSeals = (send: Send) => kindOf(send).turnBound && !isD2(send) && !isCompaction(send);
      for (const { tail, send } of adds) {
        if (
          tail === undefined ||
          tail.author !== authorOf(send) ||
          oldSeals(tail.first) ||
          oldSeals(send) ||
          step0(send)
        )
          continue;
        if (isCompaction(tail.first)) features.add("D1");
        else if (isCompaction(send)) continue;
        if (isD2(send) || isD2(tail.first)) features.add("D2");
        if (send.dedupeKey !== undefined || tail.first.dedupeKey !== undefined) features.add("D4");
      }
      if (
        expected.steps.some(
          (step) =>
            step.op === "restore" &&
            step.restore.inputs.some((input) => String(input.text).startsWith("/opus+high"))
        )
      )
        features.add("D3");
      const key = [...features].sort().join("+") || "none";
      byFeature[key] = (byFeature[key] ?? 0) + 1;
      if (key === "none" && unexplained.length < 3) unexplained.push(JSON.stringify(history));
    }
  }
  console.log("DEBUG classes", JSON.stringify(byFeature), unexplained.join(" || "));
  console.log(
    "DEBUG census",
    sample.length,
    "histories; any law broken:",
    any,
    JSON.stringify(broken)
  );
}
