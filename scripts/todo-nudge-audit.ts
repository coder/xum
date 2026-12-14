#!/usr/bin/env bun
/**
 * Measures the turn-end TODO nudge (needsTodoTurnEndNudge) on real sessions and replays candidate
 * nudge rules over them. Self-contained (node builtins only) so it runs on any host with bun.
 *
 *   bun scripts/todo-nudge-audit.ts extract ~/.xum/sessions local > local.jsonl
 *   coder ssh <workspace> -- 'bun run - extract ~/.xum/sessions <workspace>' \
 *     < scripts/todo-nudge-audit.ts > <workspace>.jsonl
 *   bun scripts/todo-nudge-audit.ts report local.jsonl <workspace>.jsonl [--since YYYY-MM-DD]
 *
 * `extract` prints one row per stream (assistant row). Rows carry no message text: TODO item
 * contents are hashed, so rows can leave the host they were read on.
 *
 * A nudge counts as useful when it closed an open item (fewer open items after its response). A
 * changed list is not enough: read nudged lists show most responses only reword an open item to
 * say what it waits on.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Status = "pending" | "in_progress" | "completed";
interface Item {
  h: string;
  s: Status;
  /** The item says why it stays open: a non-blank waitingOn, or its text (WAIT_REASON). */
  r: boolean;
}

/**
 * Words with which an agent says an item waits on something ("waits on CI", "until the user
 * answers", "after #123 merges"). Written from this host's nudged lists; a host whose lists were
 * not read checks it. The app's copy is TODO_WAIT_REASON in src/common/utils/todoList.ts: this
 * script imports nothing, so it runs on any host over `coder ssh`.
 */
const WAIT_REASON =
  /\b(wait|waits|waiting|blocked|until|once|on resume|after (the|your|it|ci|codex|merge|#)|needs? (your|the user)|your (go-ahead|choice|answer|approval)|watcher)\b/i;
type Origin = "user" | "nudge" | "machine";

interface StreamRow {
  host: string;
  session: string;
  id: string;
  ts: number;
  /** What started the stream: a user send, the turn-end TODO nudge, or anything automatic. */
  origin: Origin;
  /** No user row since the previous stream (a retry or resume); origin is inherited. */
  resumed: boolean;
  agentId: string | null;
  bashOnly: boolean;
  finish: string | null;
  calls: number;
  writes: number;
  /** Successful writes whose list differs from the list before them. */
  changingWrites: number;
  /** Calls other than todo_write after the last successful write; null without a write. */
  callsAfterLastWrite: number | null;
  /** Tool names after the last successful write, in order; empty without a write. */
  toolsAfterLastWrite: string[];
  /** The mid-turn TodoListReminderSource reminder fired after the last successful write. */
  reminderAfterLastWrite: boolean;
  listStart: Item[];
  listEnd: Item[];
  /** The turn-end TODO nudge row that follows this stream, by prompt version. */
  nudgedNext: "current" | "legacy" | null;
  usage: { input: number; cached: number; output: number };
}

const NUDGE_PREFIX = "<notification>\nYou ended your turn, but your TODO list still has";
const LEGACY_NUDGE_MARK = "Do not start new work.\n</notification>";
const REMINDER_MARK = "tool calls since you last updated the TODO list";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function readJsonl(file: string): Json[] {
  if (!existsSync(file)) return [];
  const rows: Json[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isObj(row)) rows.push(row);
    } catch {
      // A malformed line is skipped, as the app's own history load does.
    }
  }
  return rows;
}

const hash = (text: string) => createHash("sha1").update(text.trim()).digest("hex").slice(0, 12);

function todosOf(input: unknown): Item[] | null {
  if (!isObj(input) || !Array.isArray(input.todos)) return null;
  const items: Item[] = [];
  for (const todo of input.todos) {
    if (!isObj(todo)) return null;
    const content = str(todo.content);
    const status = str(todo.status);
    if (
      content === null ||
      (status !== "pending" && status !== "in_progress" && status !== "completed")
    ) {
      return null;
    }
    items.push({
      h: hash(content),
      s: status,
      r: (str(todo.waitingOn)?.trim() ?? "") !== "" || WAIT_REASON.test(content),
    });
  }
  return items;
}

const listKey = (items: readonly Item[]) =>
  items
    .map((item) => `${item.h}:${item.s}`)
    .sort()
    .join(",");
const sameList = (a: readonly Item[], b: readonly Item[]) => listKey(a) === listKey(b);
const hasOpen = (items: readonly Item[]) => items.some((item) => item.s !== "completed");
const openCount = (items: readonly Item[]) => items.filter((item) => item.s !== "completed").length;

interface Call {
  toolName: string;
  state: string | null;
  input: unknown;
  output: unknown;
  /** The raw part text, to find the mid-turn reminder attached to its result. */
  raw: string;
}

/** Bash-only `xum tool` calls by "<messageId>\0<bash toolCallId>", in side-log order. */
function bridgedCalls(sessionDir: string): Map<string, Call[]> {
  const byCall = new Map<string, Json>();
  for (const row of readJsonl(join(sessionDir, "bridge-calls.jsonl"))) {
    const callId = str(row.callId);
    if (callId === null) continue;
    const record = byCall.get(callId) ?? { ...row, state: null };
    if (row.kind === "end") {
      record.input = row.input;
      record.output = row.output;
      record.state = row.ok === true ? "output-available" : "output-error";
    } else if (row.kind === "start") {
      record.input = row.input;
    }
    byCall.set(callId, record);
  }
  const byBash = new Map<string, Call[]>();
  for (const record of byCall.values()) {
    const key = `${str(record.messageId)}\0${str(record.parentToolCallId)}`;
    const calls = byBash.get(key) ?? [];
    calls.push({
      toolName: str(record.toolName) ?? "",
      state: str(record.state),
      input: record.input,
      output: record.output,
      raw: "",
    });
    byBash.set(key, calls);
  }
  return byBash;
}

/** The stream's calls in order: nested (code_execution) and bridged (bash-only) calls inline. */
function callsOf(message: Json, bridged: Map<string, Call[]>): Call[] {
  const calls: Call[] = [];
  const parts = Array.isArray(message.parts) ? message.parts : [];
  for (const part of parts) {
    if (!isObj(part) || part.type !== "dynamic-tool") continue;
    const own: Call = {
      toolName: str(part.toolName) ?? "",
      state: str(part.state),
      input: part.input,
      output: part.output,
      raw: JSON.stringify(part.output ?? null),
    };
    const nested = Array.isArray(part.nestedCalls) ? part.nestedCalls.filter(isObj) : [];
    const viaBridge = bridged.get(`${str(message.id)}\0${str(part.toolCallId)}`) ?? [];
    const inner = [
      ...nested.map(
        (call): Call => ({
          toolName: str(call.toolName) ?? "",
          state: str(call.state),
          input: call.input,
          output: call.output,
          raw: "",
        })
      ),
      ...viaBridge,
    ];
    if (inner.length === 0) {
      calls.push(own);
    } else {
      // The parent call carries the reminder; its inner calls are the work.
      inner[inner.length - 1] = { ...inner[inner.length - 1], raw: own.raw };
      calls.push(...inner);
    }
  }
  return calls;
}

const isWrite = (call: Call) =>
  call.toolName === "todo_write" &&
  call.state === "output-available" &&
  isObj(call.output) &&
  call.output.success === true;

function textOf(message: Json): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter(isObj)
    .map((part) => (part.type === "text" ? (str(part.text) ?? "") : ""))
    .join("");
}

function nudgeKind(message: Json): "current" | "legacy" | null {
  const text = textOf(message);
  if (!text.startsWith(NUDGE_PREFIX)) return null;
  return text.includes(LEGACY_NUDGE_MARK) ? "legacy" : "current";
}

function extractSession(host: string, sessionDir: string, session: string): StreamRow[] {
  const messages = readJsonl(join(sessionDir, "chat.jsonl"));
  const bridged = bridgedCalls(sessionDir);
  const rows: StreamRow[] = [];
  let list: Item[] = [];
  let pending: Json[] = [];
  let lastOrigin: Origin = "machine";
  for (const message of messages) {
    if (message.role === "user") {
      pending.push(message);
      if (rows.length > 0 && rows[rows.length - 1].nudgedNext === null) {
        rows[rows.length - 1].nudgedNext = nudgeKind(message);
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    const metadata = isObj(message.metadata) ? message.metadata : {};
    const resumed = pending.length === 0;
    let origin: Origin = lastOrigin;
    if (!resumed) {
      const meta = (m: Json) => (isObj(m.metadata) ? m.metadata : {});
      const userSend = pending.some((m) => {
        const md = meta(m);
        const type = isObj(md.muxMetadata) ? str(md.muxMetadata.type) : null;
        return md.synthetic !== true && type !== "workspace-turn-task";
      });
      origin = userSend ? "user" : pending.some((m) => nudgeKind(m) !== null) ? "nudge" : "machine";
    }
    pending = [];
    lastOrigin = origin;

    const listStart = list;
    const calls = callsOf(message, bridged);
    let writes = 0;
    let changingWrites = 0;
    let lastWrite = -1;
    let reminderAfterLastWrite = false;
    calls.forEach((call, index) => {
      if (isWrite(call)) {
        const next = todosOf(call.input);
        if (next === null) return;
        writes += 1;
        if (!sameList(next, list)) changingWrites += 1;
        list = next;
        lastWrite = index;
        reminderAfterLastWrite = false;
      } else if (call.raw.includes(REMINDER_MARK)) {
        reminderAfterLastWrite = true;
      }
    });
    const usage = isObj(metadata.usage) ? metadata.usage : {};
    rows.push({
      host,
      session,
      id: str(message.id) ?? "",
      ts: num(metadata.timestamp),
      origin,
      resumed,
      agentId: str(metadata.agentId),
      bashOnly: metadata.toolMode === "bashOnly",
      finish: str(metadata.finishReason),
      calls: calls.length,
      writes,
      changingWrites,
      callsAfterLastWrite:
        lastWrite < 0
          ? null
          : calls.slice(lastWrite + 1).filter((call) => call.toolName !== "todo_write").length,
      toolsAfterLastWrite:
        lastWrite < 0 ? [] : calls.slice(lastWrite + 1).map((call) => call.toolName),
      reminderAfterLastWrite: lastWrite >= 0 && reminderAfterLastWrite,
      listStart,
      listEnd: list,
      nudgedNext: null,
      usage: {
        input: num(usage.inputTokens),
        cached: num(usage.cachedInputTokens),
        output: num(usage.outputTokens),
      },
    });
  }
  return rows;
}

function extract(sessionsDir: string, host: string): void {
  for (const session of readdirSync(sessionsDir).sort()) {
    const dir = join(sessionsDir, session);
    if (!existsSync(join(dir, "chat.jsonl"))) continue;
    for (const row of extractSession(host, dir, session))
      process.stdout.write(`${JSON.stringify(row)}\n`);
  }
}

// ---------------------------------------------------------------------------------------------
// report

/** One user turn: the user-started stream and, when it was nudged, the response stream. */
interface Turn {
  user: StreamRow;
  response: StreamRow | null;
}

type Rule = (row: StreamRow) => boolean;
const wroteAndOpen: Rule = (row) => row.writes > 0 && hasOpen(row.listEnd);
const RULES: Record<string, Rule> = {
  "R0 current: wrote, any open item": wroteAndOpen,
  "R1 dirty: work after the last write": (row) =>
    wroteAndOpen(row) && (row.callsAfterLastWrite ?? 0) >= 1,
  "R1k2 dirty, >=2 calls after the last write": (row) =>
    wroteAndOpen(row) && (row.callsAfterLastWrite ?? 0) >= 2,
  "R1k5 dirty, >=5 calls after the last write": (row) =>
    wroteAndOpen(row) && (row.callsAfterLastWrite ?? 0) >= 5,
  "R2 an in_progress item is open": (row) =>
    row.writes > 0 && row.listEnd.some((item) => item.s === "in_progress"),
  "R3 dirty and in_progress": (row) =>
    (row.callsAfterLastWrite ?? 0) >= 1 && row.listEnd.some((item) => item.s === "in_progress"),
  "R4 a write changed the list": (row) => row.changingWrites > 0 && hasOpen(row.listEnd),
  "R8 an open item gives no wait reason (text or waitingOn)": (row) =>
    row.writes > 0 && row.listEnd.some((item) => item.s !== "completed" && !item.r),
  "R5 dirty, no mid-turn reminder after the last write": (row) =>
    wroteAndOpen(row) && (row.callsAfterLastWrite ?? 0) >= 1 && !row.reminderAfterLastWrite,
};

/** The nudge did its job: the list after the response differs from the list it nudged. */
const nudgeChangedList = (turn: Turn) =>
  turn.response !== null && !sameList(turn.response.listEnd, turn.user.listEnd);
/**
 * The nudge did its job: it closed an open item (completed or dropped), so fewer items are open.
 * A changed list alone is not enough: most nudged agents only reword an open item to say what it
 * waits on. Counting open items needs no item matching, so rewording cannot fake it.
 */
const nudgeClosedItem = (turn: Turn) =>
  turn.response !== null && openCount(turn.response.listEnd) < openCount(turn.user.listEnd);
const responseDidWork = (turn: Turn) =>
  turn.response !== null && turn.response.calls > turn.response.writes;

const pct = (part: number, whole: number) =>
  whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(1)}%`;
/** Wilson 95% interval, in percent. */
function wilson(part: number, whole: number): string {
  if (whole === 0) return "n/a";
  const z = 1.96;
  const p = part / whole;
  const denom = 1 + (z * z) / whole;
  const center = (p + (z * z) / (2 * whole)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / whole + (z * z) / (4 * whole * whole))) / denom;
  return `${(100 * Math.max(0, center - half)).toFixed(0)}-${(100 * Math.min(1, center + half)).toFixed(0)}%`;
}

function turnsOf(rows: StreamRow[]): Turn[] {
  const bySession = new Map<string, StreamRow[]>();
  for (const row of rows) {
    const key = `${row.host}/${row.session}`;
    const list = bySession.get(key) ?? [];
    list.push(row);
    bySession.set(key, list);
  }
  const turns: Turn[] = [];
  for (const streams of bySession.values()) {
    streams.forEach((row, index) => {
      if (row.origin !== "user" || row.resumed) return;
      const after = streams[index + 1] ?? null;
      const response = row.nudgedNext !== null && after?.origin === "nudge" ? after : null;
      turns.push({ user: row, response });
    });
  }
  return turns;
}

function report(files: string[], sinceMs: number): void {
  const rows = files.flatMap((file) => readJsonl(file) as unknown as StreamRow[]);
  const all = turnsOf(rows).filter((turn) => turn.user.ts >= sinceMs);
  // The current rule's gates that a row shows: a normal end and an agent other than plan.
  const turns = all.filter((turn) => turn.user.finish === "stop" && turn.user.agentId !== "plan");
  const nudged = turns.filter((turn) => turn.user.nudgedNext !== null);
  const out: string[] = [];
  const line = (text = "") => out.push(text);

  line(`user turns: ${all.length} (${turns.length} ended normally, not plan)`);
  line(`hosts: ${[...new Set(turns.map((t) => t.user.host))].join(", ")}`);
  const predicted = turns.filter((turn) => wroteAndOpen(turn.user));
  const agree = predicted.filter((turn) => turn.user.nudgedNext !== null).length;
  line(
    `replay of R0 vs real nudges: predicted ${predicted.length}, sent ${nudged.length}, both ${agree}, ` +
      `sent but not predicted ${nudged.length - agree}, predicted but not sent ${predicted.length - agree}`
  );
  const missed = predicted.filter((turn) => turn.user.nudgedNext === null);
  const nudgedSessions = new Set(nudged.map((turn) => `${turn.user.host}/${turn.user.session}`));
  const inNudgedSession = missed.filter((turn) =>
    nudgedSessions.has(`${turn.user.host}/${turn.user.session}`)
  ).length;
  line(
    `  predicted but not sent: ${inNudgedSession} in sessions that got a nudge, ${missed.length - inNudgedSession} in sessions that never did ` +
      `(sub-agent and delegated workspaces, older builds)`
  );
  const observed = nudged.filter((turn) => turn.response !== null && wroteAndOpen(turn.user));
  line(`nudges with an observed response (the backtest population): ${observed.length}`);
  line();

  const changed = observed.filter(nudgeChangedList).length;
  const closed = observed.filter(nudgeClosedItem).length;
  const worked = observed.filter(responseDidWork).length;
  line("baseline (current rule)");
  line(
    `  nudges per user turn: ${pct(nudged.length, turns.length)} (${nudged.length}/${turns.length})`
  );
  line(
    `  nudge changed the list (rewording counts): ${pct(changed, observed.length)} [95% ${wilson(changed, observed.length)}]`
  );
  line(
    `  precision, nudge closed an open item (fewer open items): ${pct(closed, observed.length)} [95% ${wilson(closed, observed.length)}]`
  );
  line(`  response ran a tool other than todo_write: ${pct(worked, observed.length)}`);
  line(
    `  closing nudges per user turn (must not fall): ${pct(closed, turns.length)} (${closed}/${turns.length})`
  );
  const tokens = observed.reduce(
    (sum, turn) => ({
      input: sum.input + turn.response!.usage.input,
      cached: sum.cached + turn.response!.usage.cached,
      output: sum.output + turn.response!.usage.output,
    }),
    { input: 0, cached: 0, output: 0 }
  );
  const per = (n: number) => Math.round(n / Math.max(1, observed.length)).toLocaleString("en-US");
  line(
    `  tokens per nudge response: input ${per(tokens.input)} (cached ${per(tokens.cached)}), output ${per(tokens.output)}`
  );
  const noopLast = observed.filter((turn) => turn.user.callsAfterLastWrite === 0).length;
  line(`  nudged turns whose last call was todo_write: ${pct(noopLast, observed.length)}`);
  line();

  line("backtest over the observed nudges (every rule keeps a subset of R0)");
  line(
    "rule | kept | closed an item [95%] | changed the list | closed-item nudges dropped | nudges/user turn | output tokens saved"
  );
  for (const [name, rule] of Object.entries(RULES)) {
    const kept = observed.filter((turn) => rule(turn.user));
    const dropped = observed.filter((turn) => !rule(turn.user));
    const keptUseful = kept.filter(nudgeChangedList).length;
    const keptClosed = kept.filter(nudgeClosedItem).length;
    const droppedUseful = dropped.filter(nudgeClosedItem).length;
    const saved = dropped.reduce((sum, turn) => sum + turn.response!.usage.output, 0);
    const keptRate =
      (kept.length / Math.max(1, observed.length)) * (nudged.length / Math.max(1, turns.length));
    line(
      `${name} | ${kept.length} | ${pct(keptClosed, kept.length)} [${wilson(keptClosed, kept.length)}] | ` +
        `${pct(keptUseful, kept.length)} | ` +
        `${droppedUseful}/${dropped.length} | ${(100 * keptRate).toFixed(1)}% | ${saved.toLocaleString("en-US")}`
    );
  }
  process.stdout.write(`${out.join("\n")}\n`);
}

const [command, ...args] = process.argv.slice(2);
if (command === "extract" && args[0] !== undefined) {
  extract(args[0], args[1] ?? "local");
} else if (command === "report" && args.length > 0) {
  const sinceIndex = args.indexOf("--since");
  const since = sinceIndex >= 0 ? Date.parse(args[sinceIndex + 1] ?? "") : 0;
  report(
    args.filter((_, index) => sinceIndex < 0 || (index !== sinceIndex && index !== sinceIndex + 1)),
    Number.isNaN(since) ? 0 : since
  );
} else {
  process.stderr.write(
    "usage: todo-nudge-audit.ts extract <sessionsDir> [host] | report <rows.jsonl>... [--since YYYY-MM-DD]\n"
  );
  process.exit(2);
}
