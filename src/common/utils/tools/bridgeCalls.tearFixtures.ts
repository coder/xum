// Test support for the bash-only parity properties (bridgeCalls.tear.test.ts,
// bashOnlyParity.tear.test.ts under src/node/services/tools, and
// StreamingMessageAggregator.bashOnlyParity.tear.test.ts): one session of tool calls, written the
// way flat mode stores it (a tool part per call) and the way bash-only stores it (bash parts, and
// the side log's records of their `xum tool` calls).
import { gen } from "@anomaly/tear/pbt";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import type { BridgeCallRecord } from "@/common/types/stream";

export const WORKSPACE_ID = "ws-parity";
export const QUESTION_TEXT = "Which database?";

export const PARITY_TOOLS = [
  "todo_write",
  "ask_user_question",
  "notify",
  "agent_skill_read",
  "task",
  "agent_report",
  "new_context",
  "attach_file",
  "mcp_snapshot",
] as const;
export type ParityTool = (typeof PARITY_TOOLS)[number];

/**
 * The calls that act through their bash call's own result (its attachments, its new_context
 * request): the bridge takes them only while their bash call runs in the foreground (design 6).
 */
const FOREGROUND_ONLY: ReadonlySet<ParityTool> = new Set([
  "attach_file",
  "new_context",
  "mcp_snapshot",
]);

export interface ParityCall {
  callId: string;
  tool: ParityTool;
  input: Record<string, unknown>;
  /** The result the tool's own row holds in flat mode (ui_only inside it). */
  output: unknown;
  /** The CLI's exit signal: false for the tool's own failure. */
  ok: boolean;
  /** When the call started (side-log `ts`); it ends one millisecond later. */
  ts: number;
}

export interface ParityBash {
  bashId: string;
  foreground: boolean;
  calls: ParityCall[];
}

export interface ParityTurn {
  messageId: string;
  /** The user row before the turn answers this bridged question (an earlier turn's), if set. */
  answers: string | null;
  bashes: ParityBash[];
}

export interface ParitySession {
  turns: ParityTurn[];
}

// Message and bash ids where joining a message id to a bash id without a separator collides
// ("a" + "-b" is "a-" + "b"), and the same bash id appears in two messages.
const MESSAGE_IDS = ["a", "a-"] as const;
const BASH_IDS = [
  ["-b", "b"],
  ["b", "-b"],
] as const;

const SKILLS = ["deploy-notes", "review-steps"] as const;

export const questionArgs = (variant: number) => ({
  questions: [
    {
      question: QUESTION_TEXT,
      header: "Database",
      options: [
        { label: "Postgres", description: `Relational ${variant}` },
        { label: "SQLite", description: "Embedded" },
      ],
      multiSelect: false,
    },
  ],
});

const media = (filename: string, size: number) => ({
  type: "media",
  data: "A".repeat(size),
  mediaType: "image/png",
  filename,
});

/** Each tool's input, its flat row's result and its exit signal; a variant picks one outcome. */
function callOf(
  tool: ParityTool,
  ordinal: number,
  variant: number
): Pick<ParityCall, "input" | "output" | "ok"> {
  const failure = (error: string) => ({ output: { success: false, error }, ok: false });
  switch (tool) {
    case "todo_write": {
      const lists = [
        [{ content: `Plan ${ordinal}`, status: "in_progress" }],
        [
          { content: `Plan ${ordinal}`, status: "completed" },
          { content: `Build ${ordinal}`, status: "pending" },
        ],
        [],
      ];
      const todos = lists[variant];
      return { input: { todos }, output: { success: true, count: todos.length }, ok: true };
    }
    case "ask_user_question": {
      const args = questionArgs(variant);
      return {
        input: args,
        output: {
          summary: `Asked ${ordinal}`,
          ui_only: {
            ask_user_question: {
              questions: args.questions,
              answers: {},
              answerDelivery: "message",
            },
          },
        },
        ok: true,
      };
    }
    case "notify": {
      const title = `Note ${ordinal}`;
      return {
        input: { title },
        output: {
          success: true,
          title,
          ui_only: {
            notify: {
              notifiedVia: variant === 1 ? "electron" : "browser",
              workspaceId: WORKSPACE_ID,
            },
          },
        },
        ok: true,
      };
    }
    case "agent_skill_read": {
      if (variant >= SKILLS.length) {
        return { input: { name: "no-such-skill" }, ...failure("Skill not found: no-such-skill") };
      }
      const name = SKILLS[variant];
      return {
        input: { name },
        output: {
          success: true,
          skill: {
            scope: "global",
            directoryName: name,
            frontmatter: { name, description: `${name} description` },
            body: `${name} body`,
          },
        },
        ok: true,
      };
    }
    case "task": {
      const input = {
        agentId: "explore",
        prompt: `Work item ${ordinal}`,
        title: `Item ${ordinal}`,
      };
      if (variant === 2) return { input, ...failure("Task refused") };
      return { input, output: { status: "queued", taskId: taskIdOf(ordinal) }, ok: true };
    }
    case "agent_report": {
      const input = {
        reportMarkdown: `# Report ${ordinal}.${variant}`,
        title: `Report ${ordinal}`,
      };
      if (variant === 2) return { input, ...failure("Report rejected") };
      return { input, output: { success: true, message: "Report submitted" }, ok: true };
    }
    case "new_context":
      // Automatic rollover off: the tool refuses.
      if (variant === 2) return { input: {}, ...failure("Automatic rollover is off") };
      return { input: {}, output: { success: true }, ok: true };
    case "attach_file":
      if (variant === 2) return { input: { path: "missing.png" }, ...failure("No such file") };
      return {
        input: { path: "shot.png" },
        output: {
          type: "content",
          value: [{ type: "text", text: "Attached shot.png" }, media("shot.png", 4 + variant)],
        },
        ok: true,
      };
    case "mcp_snapshot": {
      // One image, two (a result's media past its first part), or an MCP error that carries one.
      const images = variant === 1 ? [media("a.png", 3), media("b.png", 5)] : [media("v.png", 6)];
      return {
        input: variant === 1 ? { views: 2 } : {},
        output: {
          type: "content",
          value: [
            { type: "text", text: variant === 2 ? "Snapshot failed" : "Snapshot" },
            ...images,
          ],
          ...(variant === 2 ? { isError: true } : {}),
        },
        ok: variant !== 2,
      };
    }
  }
}

export const taskIdOf = (ordinal: number) => `task-${ordinal}`;

interface CallDraw {
  tool: number;
  variant: number;
}
interface BashDraw {
  foreground: boolean;
  calls: CallDraw[];
}
interface TurnDraw {
  answer: boolean;
  bashes: BashDraw[];
}

const callDraw = gen.record({
  tool: gen.int({ min: 0, max: PARITY_TOOLS.length - 1 }),
  variant: gen.int({ min: 0, max: 2 }),
});
const bashDraw = gen.record({
  foreground: gen.bool(),
  calls: gen.array(callDraw, { maxLength: 3 }),
});
const turnDraw = gen.record({
  answer: gen.bool(),
  bashes: gen.array(bashDraw, { minLength: 1, maxLength: 2 }),
});

/** Turn `turn`'s message timestamp; its calls start after it and before the next row's. */
export const turnTime = (turn: number) => 1000 * (2 * turn + 1);

/**
 * A legal session of drawn turns: a call that acts through its bash call's result makes its bash
 * call a foreground one, and an answer names the latest earlier question still unanswered.
 */
export function resolveSession(draws: readonly TurnDraw[]): ParitySession {
  let ordinal = 0;
  const open: string[] = [];
  const turns = draws.map((draw, turn): ParityTurn => {
    const answers = draw.answer ? (open.pop() ?? null) : null;
    let offset = 1;
    const bashes = draw.bashes.map((bash, index): ParityBash => {
      const calls = bash.calls.map(({ tool: toolIndex, variant }): ParityCall => {
        const tool = PARITY_TOOLS[toolIndex];
        const callId = `xumtool-${ordinal}`;
        const call = {
          callId,
          tool,
          ts: turnTime(turn) + offset,
          ...callOf(tool, ordinal, variant),
        };
        if (tool === "ask_user_question") open.push(callId);
        ordinal += 1;
        offset += 2;
        return call;
      });
      const foreground = bash.foreground || calls.some((call) => FOREGROUND_ONLY.has(call.tool));
      return { bashId: BASH_IDS[turn][index], foreground, calls };
    });
    return { messageId: MESSAGE_IDS[turn], answers, bashes };
  });
  return { turns };
}

export const sessionGen = gen
  .array(turnDraw, { minLength: 1, maxLength: MESSAGE_IDS.length })
  .map(resolveSession);

export const callsOf = (session: ParitySession): ParityCall[] =>
  session.turns.flatMap((turn) => turn.bashes.flatMap((bash) => bash.calls));

/**
 * The side log's record of a call: the result's ui_only kept apart from its output (a tool row
 * keeps it inside), keyed by the assistant message and the bash call that made it.
 */
export function recordOf(
  messageId: string,
  bashId: string,
  call: ParityCall,
  ended = true
): BridgeCallRecord {
  const { ui_only: uiOnly = null, ...output } = call.output as Record<string, unknown>;
  return {
    callId: call.callId,
    messageId,
    parentToolCallId: bashId,
    toolName: call.tool,
    input: call.input,
    ts: call.ts,
    processId: null,
    work: null,
    result: ended ? { output, ui_only: uiOnly, ok: call.ok, ts: call.ts + 1 } : null,
  };
}

/** Every call's ended record, in the order the side log appended them (the calls' order). */
export const sideLogOf = (session: ParitySession): BridgeCallRecord[] =>
  session.turns.flatMap((turn) =>
    turn.bashes.flatMap((bash) =>
      bash.calls.map((call) => recordOf(turn.messageId, bash.bashId, call))
    )
  );

export const bashInputOf = (bash: ParityBash) => ({
  script: bash.calls.map((call) => `xum tool ${call.tool}`).join("; ") || "true",
  timeout_secs: 60,
  run_in_background: !bash.foreground,
  display_name: `Step ${bash.bashId}`,
});

/** What the bash tool returns before the bridge adds what its calls carry. */
export const BASH_OUTPUT = {
  success: true as const,
  output: "ok",
  exitCode: 0 as const,
  wall_duration_ms: 5,
};

/** A dynamic tool part as a message stores it. */
export const toolPart = (
  toolCallId: string,
  toolName: string,
  input: unknown,
  output: unknown
) => ({
  type: "dynamic-tool" as const,
  toolCallId,
  toolName,
  state: "output-available" as const,
  input,
  output,
});

/** The flat-mode parts of a turn: each bash call, then the tool calls of its step. */
export const flatPartsOf = (turn: ParityTurn) => [
  ...turn.bashes.flatMap((bash) => [
    toolPart(bash.bashId, "bash", bashInputOf(bash), BASH_OUTPUT),
    ...bash.calls.map((call) => toolPart(call.callId, call.tool, call.input, call.output)),
  ]),
  { type: "text" as const, text: `Done with turn ${turn.messageId}.` },
];

export type ParityMode = "flat" | "bashOnly";

/**
 * The session's chat rows in one mode: per turn a user row (the answer to a bridged question when
 * the turn answers one, as the dock sends it) and the assistant row. Bash-only keeps a bash part
 * per bash call with `bashOutput` as its result, and no part for the calls it made.
 */
export function transcriptOf(
  session: ParitySession,
  mode: ParityMode,
  bashOutput: (turn: ParityTurn, bash: ParityBash) => unknown = () => BASH_OUTPUT
): MuxMessage[] {
  return session.turns.flatMap((turn, index) => {
    const userMetadata = { historySequence: 2 * index, timestamp: turnTime(index) - 1 };
    const user =
      turn.answers === null
        ? createMuxMessage(`u-${index}`, "user", "Carry on.", userMetadata)
        : createMuxMessage(`u-${index}`, "user", "The user answered", {
            ...userMetadata,
            muxMetadata: {
              type: "normal",
              askUserQuestionAnswer: {
                toolCallId: turn.answers,
                answers: { [QUESTION_TEXT]: "SQLite" },
              },
            },
          });
    const parts =
      mode === "flat"
        ? flatPartsOf(turn)
        : [
            ...turn.bashes.map((bash) =>
              toolPart(bash.bashId, "bash", bashInputOf(bash), bashOutput(turn, bash))
            ),
            { type: "text" as const, text: `Done with turn ${turn.messageId}.` },
          ];
    const assistant = createMuxMessage(
      turn.messageId,
      "assistant",
      "",
      { historySequence: 2 * index + 1, timestamp: turnTime(index) },
      parts
    );
    return [user, assistant];
  });
}
