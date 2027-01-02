import type { TimelineEventKind } from "@/common/orpc/schemas/timeline";
import { toolMention } from "@/common/utils/tools/toolMention";
import { WORKFLOW_RESULT_MESSAGE_OPENING_SENTENCE } from "@/common/utils/workflowRunMessages";

// Fallback openings used when specific muxMetadata is absent or only a persisted digest remains.
// Prompt producers and timeline classification share them so their wording cannot drift.
export const BASH_MONITOR_WAKE_HEADINGS = {
  matched: "A background bash monitor matched output.",
  lost: "Xum restarted and background bash monitors were lost.",
  mixed: "Background bash monitor updates (including monitors lost to a Xum restart).",
  // Do not reword existing headings above: persisted timeline rows classify by exact prefix.
  exited: "A monitored background bash process finished.",
  failed: "A background bash monitor failed at runtime.",
  mixedRuntimeFailure: "Background bash monitor updates (including runtime monitor failures).",
  // A wake of exit wakes only: their bash-only calls armed no monitor, so it names none.
  processExited: "A background bash process exited.",
} as const;

export const BACKGROUND_WORK_WAKE_OPENINGS = {
  subagentsCompleted: "Background sub-agent task(s) have completed.",
  subagentsFailed: "Background sub-agent task(s) failed terminally and will not produce reports.",
  workspaceTurnsTerminal: "Background workspace turn(s) have reached a terminal state:",
  cliRunsTerminal: "Background workspace run(s) have ended:",
  awaitableWorkActive: "You have active background ",
  ownProcessHoldNudge: "Your report is waiting for these background processes, which still run:",
  ownProcessesEnded: "Your background processes ended without waking you.",
} as const;

/**
 * Appended to a reported child's own monitor wake, or to the user's answer to its question, when
 * its parent runs bash-only. That parent learns results from its `xum tool` calls, which have all
 * returned, so the late turn's end reaches it as nothing (WorkspaceTurnCreateArgs.silentLate) and
 * only the child's choice to report reaches it.
 */
export function silentLateTurnNote(childBashOnly: boolean): string {
  return (
    "You already sent your final report, and your creator does not see how this turn ends. If " +
    "this turn changes your result or gives your creator something to act on, send that to it with " +
    `${toolMention("task_send_message", childBashOnly)} before you end your turn.`
  );
}

/**
 * Appended to the turns of a reactivated sub-agent whose report waits for its own background
 * processes: their wakes, and Xum's nudge and resume. The delegated turn settles with the report
 * the sub-agent wrote before them (TaskService's HeldReply), so the end of such a turn reaches
 * the parent only as what the sub-agent sends it with task_send_message, as for a silent late turn
 * (silentLateTurnNote). Unlike that turn's, its report has not gone out yet: an earlier message
 * whose answer needed the processes gets that answer only from this turn, so the note names that
 * case (live, a Haiku 5.5 sub-agent told only of changed results judged such an answer no news).
 * Only a bash-only call arms an exit wake, so the sub-agent runs bash-only.
 */
export const HELD_REPORT_TURN_NOTE =
  "Your creator gets the report you already wrote, not the final message of this turn. If this " +
  "turn finishes something your creator asked for, changes your result or gives your creator " +
  `something to act on, send that to it with ${toolMention("task_send_message", true)} before you end your turn.`;

/**
 * The turn-end todo nudge. TodoListReminderSource only speaks inside tool results, from the 5th
 * tool call after a todo_write on, so a model that writes a list, makes a few calls and then
 * ends its turn with text leaves the pinned list stale (pstack dogfood: "1 in progress, 5
 * pending" after a finished fix). AgentSession sends this prompt as a turn.stop continuation, at
 * most once per user turn, so the model can bring the list up to date and finish open items it
 * can still do. The nudged turn keeps the turn's tools, so it can continue normally.
 *
 * The "Do not start" sentence exists because a transcript audit (2026-10-25) found nudged turns
 * that started a step their own previous message said waits on a review or a merge. An item that
 * stays open on purpose records why in waitingOn rather than in a sentence: needsTodoTurnEndNudge
 * skips a list whose open items all give a wait reason, so the next turn end stays quiet.
 *
 * The prompt is constant on purpose: the todo text is model-written (a prompt injection can put
 * instructions there), so it must not come back as a user row. The model already sees its own
 * todo_write calls in context.
 */
const todoTurnEndNudge = (bashOnly: boolean) => `<notification>
You ended your turn, but your TODO list still has pending or in-progress items that do not say what they wait on. First finish the open items that are still in scope and that you can do now. Do not start an item that waits on something. Then update the list with ${toolMention("todo_write", bashOnly)} so it matches what you actually did: mark finished items completed and remove items you dropped. If an item stays open on purpose, for example because it waits for the user, keep it and set its waitingOn to what it waits on.
</notification>`;
export const TODO_TURN_END_NUDGE = todoTurnEndNudge(false);
/** The TODO nudge of a bash-only turn, which runs todo_write as a `xum tool` command. */
export const BASH_ONLY_TODO_TURN_END_NUDGE = todoTurnEndNudge(true);

/**
 * Earlier texts of the current nudge (the nudged turn kept its tools). Histories still hold them,
 * so the transcript keeps rendering those rows as the compact "current" nudge row.
 */
const EARLIER_TODO_TURN_END_NUDGES: readonly string[] = [
  // #7503 (flat) and #8554 (bash-only)
  ...["todo_write", "`xum tool todo_write`"].map(
    (todoWrite) => `<notification>
You ended your turn, but your TODO list still has pending or in-progress items. First finish the open items that are still in scope and that you can do now. Do not start an item that you said waits on something. Then update the list with ${todoWrite} so it matches what you actually did: mark finished items completed and remove items you dropped. If an item stays open on purpose, for example because it waits for the user, keep it and say why in one sentence.
</notification>`
  ),
  // #7027
  `<notification>
You ended your turn, but your TODO list still has pending or in-progress items. First finish the open items that are still in scope and that you can do now. Then update the list with todo_write so it matches what you actually did: mark finished items completed and remove items you dropped. If an item stays open on purpose, for example because it waits for the user, keep it and say why in one sentence.
</notification>`,
];

/**
 * The nudge text that #6720 shipped (todo_write-only turns). Histories still hold it, so the
 * transcript keeps rendering those rows as the compact nudge row.
 */
export const LEGACY_TODO_TURN_END_NUDGES: readonly string[] = [
  `<notification>
You ended your turn, but your TODO list still has pending or in-progress items. Update it now with todo_write so it matches what you actually did: mark finished items completed and remove items you dropped. If an item is still open on purpose, keep it and say why in one sentence. Do not start new work.
</notification>`,
];

/**
 * Which turn-end TODO nudge `text` is exactly: "current" (the nudged turn keeps its tools and
 * finishes open items), "legacy" (a todo_write-only list update), or null for any other text.
 */
export function classifyTodoTurnEndNudgePrompt(text: string): "current" | "legacy" | null {
  if (
    text === TODO_TURN_END_NUDGE ||
    text === BASH_ONLY_TODO_TURN_END_NUDGE ||
    EARLIER_TODO_TURN_END_NUDGES.includes(text)
  ) {
    return "current";
  }
  return LEGACY_TODO_TURN_END_NUDGES.includes(text) ? "legacy" : null;
}

/**
 * The turn-end status page nudge of the Agent interface view. The user sees the agent's
 * status.html instead of the transcript, but agents often end whole turns without replacing the
 * seeded placeholder or updating the page, so AgentSession sends this prompt as a turn.stop
 * continuation, at most once per user turn, when the page is blank or still shows the placeholder,
 * or a turn that ran tools left it unchanged. Constant, like the TODO nudge: no model-written text.
 */
export const STATUS_PAGE_TURN_END_NUDGE = `<notification>
You ended your turn, but the status page the user sees instead of this chat is blank, still shows Xum's placeholder, or did not change this turn. Update $XUM_SCRATCH_DIR/artifacts/status.html in place now so it shows the current status, progress and results, and anything that waits on the user. Do not redo work you already did.
</notification>`;

/**
 * The same nudge in status page agent mode (artifacts-status-page-agent): the status page agent
 * owns the page, so the main agent is asked for a status_update call instead of an edit. Sent
 * only when the turn sent no status_update: the page lags those calls, so an unchanged page alone
 * does not mean the agent skipped its update.
 */
const statusPageAgentTurnEndNudge = (bashOnly: boolean) => `<notification>
You ended your turn without a status update, and the status page the user sees instead of this chat is blank, still shows Xum's placeholder, or did not change this turn. Call ${toolMention("status_update", bashOnly)} now with the current status, progress and results, and anything that waits on the user. Do not redo work you already did.
</notification>`;
export const STATUS_PAGE_AGENT_TURN_END_NUDGE = statusPageAgentTurnEndNudge(false);
/** The status page agent nudge of a bash-only turn, where status_update is a `xum tool` command. */
export const BASH_ONLY_STATUS_PAGE_AGENT_TURN_END_NUDGE = statusPageAgentTurnEndNudge(true);

const STATUS_PAGE_TURN_END_NUDGES = [
  STATUS_PAGE_TURN_END_NUDGE,
  STATUS_PAGE_AGENT_TURN_END_NUDGE,
  BASH_ONLY_STATUS_PAGE_AGENT_TURN_END_NUDGE,
];

/**
 * The turn-end layout nudge. Once a turn ends, Xum audits every published HTML artifact that
 * changed since its last audit (layoutAudit/turnEndLayoutAudit.ts), and sends this prompt as a
 * turn.stop continuation, at most once per user turn, only when a page has an issue that no
 * publish result has listed yet. Constant, like the other nudges: the issue text comes from the
 * page, so no path, selector or count of it may come back as a user row. A publish result
 * carries the issues, and commits them to the fix-loop memory, so the next turn end stays silent
 * for them.
 */
const layoutTurnEndNudge = (bashOnly: boolean) => `<notification>
You ended your turn, but Xum checked the layout of a published HTML artifact that changed since you last published it and found an issue that no publish result has shown you. Publish each HTML artifact that changed since you last published it again with ${bashOnly ? toolMention("artifact", true) : "the artifact tool"}: its result lists the layout issues. Fix the ones that matter and publish again to confirm. Do not redo work you already did.
</notification>`;
export const LAYOUT_TURN_END_NUDGE = layoutTurnEndNudge(false);
/** The layout nudge of a bash-only turn, where the artifact tool is a `xum tool` command. */
export const BASH_ONLY_LAYOUT_TURN_END_NUDGE = layoutTurnEndNudge(true);

/** Joins Xum's turn-end nudges (TODO, status page, then layout) into one continuation. */
export const TURN_END_NUDGE_SEPARATOR = "\n\n";

/**
 * Which turn-end status page nudge (either variant) `text` is exactly: "status-page" alone,
 * "todo-and-status-page" when it follows the TODO nudge in one continuation, or null for any
 * other text.
 */
export function classifyStatusPageTurnEndNudgePrompt(
  text: string
): "status-page" | "todo-and-status-page" | null {
  if (STATUS_PAGE_TURN_END_NUDGES.includes(text)) return "status-page";
  // Any current TODO nudge text, earlier ones included: joined rows stored before the TODO
  // prompt's last change must keep their compact row.
  const statusSuffix = STATUS_PAGE_TURN_END_NUDGES.map(
    (nudge) => `${TURN_END_NUDGE_SEPARATOR}${nudge}`
  ).find((suffix) => text.endsWith(suffix));
  return statusSuffix != null &&
    classifyTodoTurnEndNudgePrompt(text.slice(0, -statusSuffix.length)) === "current"
    ? "todo-and-status-page"
    : null;
}

/** Which nudges a turn-end layout nudge row was joined after, in one continuation. */
export interface LayoutTurnEndNudgeParts {
  todo: boolean;
  statusPage: boolean;
}

/**
 * Whether `text` is exactly the turn-end layout nudge, alone or after the TODO and/or status page
 * nudge in one continuation (the order they are joined in), and which of those it follows, so the
 * collapsed row can name every action the hidden prompt asked for. Any other text, a plugin's
 * prompt included, is null: that row keeps its full bubble.
 */
export function classifyLayoutTurnEndNudgePrompt(text: string): LayoutTurnEndNudgeParts | null {
  const layoutNudges = [LAYOUT_TURN_END_NUDGE, BASH_ONLY_LAYOUT_TURN_END_NUDGE];
  if (layoutNudges.includes(text)) return { todo: false, statusPage: false };
  const suffix = layoutNudges
    .map((nudge) => `${TURN_END_NUDGE_SEPARATOR}${nudge}`)
    .find((candidate) => text.endsWith(candidate));
  if (suffix == null) return null;
  const before = text.slice(0, -suffix.length);
  if (classifyTodoTurnEndNudgePrompt(before) === "current") {
    return { todo: true, statusPage: false };
  }
  const statusPage = classifyStatusPageTurnEndNudgePrompt(before);
  if (statusPage == null) return null;
  return { todo: statusPage === "todo-and-status-page", statusPage: true };
}

const PROMPT_OPENINGS_BY_KIND: ReadonlyArray<{
  kind: TimelineEventKind;
  openings: readonly string[];
}> = [
  { kind: "turn.monitor_wake", openings: Object.values(BASH_MONITOR_WAKE_HEADINGS) },
  { kind: "workflow.result", openings: [WORKFLOW_RESULT_MESSAGE_OPENING_SENTENCE] },
  { kind: "turn.background_wake", openings: Object.values(BACKGROUND_WORK_WAKE_OPENINGS) },
];

/**
 * Classifies a machine-authored turn from its prompt text. Also used on persisted timeline rows,
 * whose digest is whitespace-collapsed and truncated to 120 characters, so every opening above must
 * stay single-spaced and shorter than that.
 */
export function classifyMachineTurnPromptKind(text: string): TimelineEventKind | null {
  const normalized = text.trimStart();
  for (const entry of PROMPT_OPENINGS_BY_KIND) {
    if (entry.openings.some((opening) => normalized.startsWith(opening))) {
      return entry.kind;
    }
  }
  return null;
}
