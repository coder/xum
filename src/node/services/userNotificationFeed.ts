import { randomUUID } from "node:crypto";
import type {
  UserNotificationItem,
  UserNotificationKind,
  UserNotificationPoll,
} from "@/common/orpc/schemas/userNotifications";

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

  asked(workspaceId: string, toolCallId: string, body: string): void {
    this.ask(workspaceId, toolCallId, body, false);
  }

  private ask(workspaceId: string, id: string, body: string, blockingQuestion: boolean): void {
    const { asks } = this.entries(workspaceId);
    if (asks.has(id)) return;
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
    for (const [id, ask] of this.workspaces.get(workspaceId)?.asks ?? []) {
      if (ask.blockingQuestion && id !== question?.toolCallId) this.answered(workspaceId, id);
    }
    if (question) this.ask(workspaceId, question.toolCallId, question.body, true);
  }

  /** The chat was cleared, reset or compacted: its earlier questions take no answer any more. */
  contextDropped(workspaceId: string): void {
    this.workspaces.get(workspaceId)?.asks.clear();
  }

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
    const after = this.seqOf(input.after);

    const news: Array<{ workspaceId: string; entries: FeedEntry[] }> = [];
    for (const [workspaceId, { asks, turn }] of this.workspaces) {
      // A new question comes before the end of its own turn, which says less. One the client
      // already knows does not silence later turns.
      const entries = [[...asks.values()].at(-1), turn].filter(
        (entry): entry is FeedEntry =>
          entry != null && entry.seq > after && input.kinds.includes(entry.kind)
      );
      if (entries.length > 0) news.push({ workspaceId, entries });
    }
    news.sort((a, b) => b.entries[0].seq - a.entries[0].seq);

    const items: UserNotificationItem[] = [];
    for (const { workspaceId, entries } of news) {
      if (items.length === MAX_USER_NOTIFICATIONS) break;
      const workspace = await lookup(workspaceId);
      if (!workspace) continue;
      const entry = entries.find((e) => e.kind !== "finished" || workspace.notifyOnResponse);
      if (!entry) continue;
      const { kind, body, at } = entry;
      items.push({ workspaceId, kind, title: workspace.title, body, at });
    }
    return { cursor, items };
  }

  /** Another epoch, or a cursor this server never made, counts from the start. */
  private seqOf(cursor: string): number {
    const [epoch, seq] = cursor.split(":");
    const parsed = Number(seq);
    return epoch === this.epoch && Number.isSafeInteger(parsed) ? parsed : 0;
  }
}
