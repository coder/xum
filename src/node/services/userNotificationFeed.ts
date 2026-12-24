import { randomUUID } from "node:crypto";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import type { BashSandboxApprovalEvent, StreamEndEvent } from "@/common/types/stream";
import type { UserPreferences } from "@/common/config/schemas/userPreferences";
import { log } from "@/node/services/log";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { isSuccessfulToolResult } from "@/node/services/aiServiceEventGuards";
import {
  isAsyncAskUserQuestionOutput,
  parseAskUserQuestionAnswerMetadata,
} from "@/common/utils/tools/askUserQuestionSummary";
import { getToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import type {
  UserNotificationItem,
  UserNotificationKind,
  UserNotificationPoll,
} from "@/common/orpc/schemas/userNotifications";

const PLAN_READY = "Plan ready to review";

/** What a finished turn tells the user, or null for compaction: context upkeep that neither
 * answers them nor replaces what the last turn said. */
function describeTurnEnd(
  event: StreamEndEvent
): { kind: UserNotificationKind; body: string } | null {
  const { agentId, mode } = event.metadata;
  if (agentId === "compact" || mode === "compact") return null;
  if (event.parts.some(isFinishedPlan)) return { kind: "needs_you", body: PLAN_READY };
  return { kind: "finished", body: finalText(event.parts) || "Response complete" };
}

type TurnPart = StreamEndEvent["parts"][number];

function isFinishedPlan(part: TurnPart): boolean {
  return (
    part.type === "dynamic-tool" &&
    part.toolName === "propose_plan" &&
    part.state === "output-available" &&
    isSuccessfulToolResult(part.output)
  );
}

/** The text after the turn's last tool call. */
function finalText(parts: TurnPart[]): string {
  return parts
    .slice(parts.findLastIndex((part) => part.type !== "text") + 1)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

/** Newest first; a client away for long needs the latest news, not a backlog. */
export const MAX_USER_NOTIFICATIONS = 20;
const MAX_BODY_LENGTH = 200;

interface FeedEntry {
  seq: number;
  kind: UserNotificationKind;
  body: string;
  at: number;
}

interface WorkspaceEntries {
  /** What the user has yet to answer, by tool call id. It outlives turns: a non-blocking question
   * stays open while the agent works on. */
  asks: Map<string, FeedEntry & { blockingQuestion: boolean }>;
  /** How the last turn ended; gone once another turn starts. */
  turn: FeedEntry | null;
}

/** What the feed needs to know about a workspace to name it, or null when it must stay silent. */
export interface NotifiableWorkspace {
  title: string;
  /** Notify on all responses is on (userPreferences.notifications). */
  notifyOnResponse: boolean;
}

/** A side chat is part of its main chat's flow (App.tsx), and an archived chat is put away. */
export function notifiableWorkspace(
  metadata: FrontendWorkspaceMetadata,
  preferences: UserPreferences | undefined
): NotifiableWorkspace | null {
  if (
    metadata.sideChatParentWorkspaceId != null ||
    isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)
  ) {
    return null;
  }
  const notify = preferences?.notifications?.notifyOnResponseByWorkspace?.[metadata.id];
  return { title: metadata.title ?? metadata.name, notifyOnResponse: notify === true };
}

/**
 * What each workspace has to tell the user now, kept as the events happen, so a phone's background
 * check costs one map scan instead of a replay of every chat.
 *
 * It holds the current state, not a history: an answered question or a chat that moved on is no
 * news. In memory on purpose. After a restart the epoch in the cursor no longer matches, and the
 * client gets everything recorded since the start.
 */
export class UserNotificationFeed {
  private readonly epoch = randomUUID();
  private readonly workspaces = new Map<string, WorkspaceEntries>();
  private seq = 0;

  constructor(private readonly now: () => number) {}

  private entries(workspaceId: string): WorkspaceEntries {
    let entries = this.workspaces.get(workspaceId);
    if (!entries) {
      entries = { asks: new Map(), turn: null };
      this.workspaces.set(workspaceId, entries);
    }
    return entries;
  }

  private entry(kind: UserNotificationKind, body: string): FeedEntry {
    const text = body.trim();
    this.seq += 1;
    return {
      seq: this.seq,
      kind,
      body: text.length > MAX_BODY_LENGTH ? `${text.slice(0, MAX_BODY_LENGTH - 1)}…` : text,
      at: this.now(),
    };
  }

  turnStarted(workspaceId: string): void {
    const entries = this.workspaces.get(workspaceId);
    if (entries) entries.turn = null;
  }

  turnEnded(workspaceId: string, kind: UserNotificationKind, body: string): void {
    this.entries(workspaceId).turn = this.entry(kind, body);
  }

  streamEnded(event: StreamEndEvent): void {
    // Runs inside the turn's own stream-end listeners: a malformed event must not stop them.
    try {
      const end = describeTurnEnd(event);
      if (end) this.turnEnded(event.workspaceId, end.kind, end.body);
    } catch (error) {
      log.error("Failed to note a turn's end for notifications", { error });
    }
  }

  sandboxApproval(event: BashSandboxApprovalEvent): void {
    if (!event.pending) return this.answered(event.workspaceId, event.toolCallId);
    const command = event.script.trim().split("\n")[0];
    this.asked(event.workspaceId, event.toolCallId, `Approve: ${command}`);
  }

  /** A finished tool call, made directly or through `xum tool`: notes a non-blocking question. */
  toolEnded(workspaceId: string, toolCallId: string, toolName: string, result: unknown): void {
    if (toolName !== "ask_user_question" || !isAsyncAskUserQuestionOutput(result)) return;
    const question = getToolOutputUiOnly(result)?.ask_user_question?.questions[0]?.question;
    this.asked(workspaceId, toolCallId, question ?? "Waiting on you");
  }

  /** The user's message carries answers to non-blocking questions. */
  answersSent(workspaceId: string, muxMetadata: unknown): void {
    for (const { toolCallId } of parseAskUserQuestionAnswerMetadata(muxMetadata) ?? []) {
      this.answered(workspaceId, toolCallId);
    }
  }

  /** A new question or approval. Providers may reuse a tool call id: the later one replaces the
   * earlier, as in getAskUserQuestionOccurrences. */
  asked(workspaceId: string, toolCallId: string, body: string): void {
    this.ask(workspaceId, toolCallId, body, false);
  }

  private ask(workspaceId: string, id: string, body: string, blockingQuestion: boolean): void {
    const { asks } = this.entries(workspaceId);
    // Deleted first, so the newest ask is always the map's last.
    asks.delete(id);
    asks.set(id, { ...this.entry("needs_you", body), blockingQuestion });
  }

  answered(workspaceId: string, toolCallId: string): void {
    this.workspaces.get(workspaceId)?.asks.delete(toolCallId);
  }

  /** The blocking question the workspace's turn waits on now, or null once it waits no more. */
  blockingQuestion(
    workspaceId: string,
    question: { toolCallId: string; body: string } | null
  ): void {
    const { asks } = this.entries(workspaceId);
    for (const [id, ask] of asks) {
      if (ask.blockingQuestion && id !== question?.toolCallId) asks.delete(id);
    }
    // Told of every change, so the question may be a known one that still waits.
    if (question && asks.get(question.toolCallId)?.blockingQuestion !== true)
      this.ask(workspaceId, question.toolCallId, question.body, true);
  }

  /** The chat was compacted: its earlier questions take no answer any more. */
  compacted(workspaceId: string): void {
    this.workspaces.get(workspaceId)?.asks.clear();
  }

  /** The chat was cleared, reset or removed: nothing it said is news any more. */
  forget(workspaceId: string): void {
    this.workspaces.delete(workspaceId);
  }

  /**
   * The news after `after`. A client without a cursor starts at now and gets nothing old.
   * `lookup` runs only for workspaces with news, so a check that finds none reads no config.
   */
  async poll(
    input: { after?: string | null; kinds: readonly UserNotificationKind[] },
    lookup: (workspaceId: string) => Promise<NotifiableWorkspace | null>
  ): Promise<UserNotificationPoll> {
    const cursor = `${this.epoch}:${this.seq}`;
    if (input.after == null) return { cursor, items: [] };

    const items: UserNotificationItem[] = [];
    for (const { workspaceId, entries } of this.newsAfter(this.seqOf(input.after), input.kinds)) {
      if (items.length === MAX_USER_NOTIFICATIONS) break;
      const workspace = await lookup(workspaceId);
      const entry = entries.find((e) => e.kind !== "finished" || workspace?.notifyOnResponse);
      if (!workspace || !entry) continue;
      const { kind, body, at } = entry;
      items.push({ workspaceId, kind, title: workspace.title, body, at });
    }
    return { cursor, items };
  }

  /** Workspaces with news after `after`, newest first, each with its candidates in order. */
  private newsAfter(
    after: number,
    kinds: readonly UserNotificationKind[]
  ): Array<{ workspaceId: string; entries: FeedEntry[] }> {
    const news: Array<{ workspaceId: string; entries: FeedEntry[] }> = [];
    for (const [workspaceId, { asks, turn }] of this.workspaces) {
      // A new question comes before the end of its own turn, which says less. One the client
      // already knows does not silence later turns.
      const entries = [[...asks.values()].at(-1), turn].filter(
        (entry): entry is FeedEntry =>
          entry != null && entry.seq > after && kinds.includes(entry.kind)
      );
      if (entries.length > 0) news.push({ workspaceId, entries });
    }
    return news.sort((a, b) => b.entries[0].seq - a.entries[0].seq);
  }

  /** Another epoch, or a cursor this server never made, counts from the start. */
  private seqOf(cursor: string): number {
    const [epoch, seq] = cursor.split(":");
    const parsed = Number(seq);
    return epoch === this.epoch && Number.isSafeInteger(parsed) ? parsed : 0;
  }
}
