/**
 * The chat history flow of one workspace, as a user reaches it: messages appended (plain, with
 * the sequence a recovered partial brings, and compaction boundaries), the app restarted over the
 * same files, messages deleted and history truncated, and reads, on one workspace whose
 * chat.jsonl, chat-archive.jsonl and sequence floor an older build may have left in any state the
 * historyLoad oracle's grammar names. Two backends share the files, as two Xum processes on one
 * home do: each has its own in-process mutex, and only the history write lock file is shared.
 *
 * The promises it checks are the user-visible ones of the historyLoad oracle's laws: a plain
 * append is never refused while a safe sequence is left (no brick); every sequence it takes is a
 * safe integer above every safe one the workspace held, and none is issued twice (sequences are
 * fresh); an appended message reads back with its text and sequence until a removal reports it
 * removed, and no removed message comes back (append round trips); and every read, on either
 * backend, agrees with the full read (reads agree). Its own model adds three: the provider read
 * is the full read from the latest boundary the test appended; an edit (truncateAfterMessage)
 * that succeeds removes its target and every row after it, and keeps the rows before it when it
 * is the round's only removal; and a truncation (truncateHistory) removes the oldest rows up to
 * its share and keeps the rest.
 *
 * Run it with `make test-tear`. Each planted bug (BUGS) fails the invariants it lists, the proof
 * that they can fail: `tear test tests/tear/history.tear.ts --bug-name <name>`.
 */
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  CHAT_ARCHIVE_FILE_NAME,
  CHAT_FILE_NAME,
  HISTORY_SEQUENCE_FLOOR_FILE_NAME,
} from "@/common/constants/paths";
import type { MuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import { assignXumEnvironmentValue } from "@/common/compat/xumEnv";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { safeStringifyForCounting } from "@/common/utils/tokens/safeStringifyForCounting";
import { HistoryService } from "@/node/services/historyService";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { getTokenizerForModel } from "@/node/utils/main/tokenizer";

// tear test loads no preload (tests/setup.ts), so this file pins the approximate tokenizer
// itself: truncateHistory counts tokens, and WEIGHT_RATIO is measured with the approximate
// tokenizer. FORCE_REAL_TOKENIZER=1 in the environment would win over APPROX_TOKENIZER, so it
// is turned off too (under both the XUM_ and MUX_ names).
assignXumEnvironmentValue(process.env, "FORCE_REAL_TOKENIZER", "0");
assignXumEnvironmentValue(process.env, "APPROX_TOKENIZER", "1");

const WS = "ws";
const MAX = Number.MAX_SAFE_INTEGER;

/**
 * The planted bugs (`--bug-name <name>`; `--plant-bug` plants BUG), each with the invariants that
 * catch it: every invariant below fails under at least one of them.
 */
const BUGS = {
  /** The floor file's write is lost, so a removal reserves nothing. */
  "floor-write-lost": ["sequences are fresh"],
  /** The cross-process write lock is skipped, so both backends write at once. */
  "no-write-lock": [
    "sequences are never reissued",
    "an append reads back",
    "a removed row stays removed",
  ],
  /** A plain append counts a sequence that is no safe integer (2.5, 2^53) as the newest. */
  "unsafe-sequence-counts": ["no brick"],
  /** Every rewrite of chat.jsonl (removal, edit, rotation) is lost after it reports success. */
  "chat-rewrite-lost": ["no row twice"],
  /** deleteMessage reports its row removed and leaves it in place. */
  "delete-reports-without-removing": ["a removed row stays removed"],
  /** deleteMessage does not find the newest row, so it fails and leaves the row in place. */
  "delete-misses-newest": ["a removal of a row removes it"],
  /** truncateAfterMessage cuts at the newest row instead of its target. */
  "edit-cuts-at-newest": ["an edit removes the rows after its target"],
  /** Each backend caches its full read and drops the cache only on its own appends. */
  "full-read-cached": ["backends read alike"],
  /** The full read opens chat-archive.jsonl without tolerating its absence. */
  "archive-required": ["reads never fail"],
  /** A refused append no longer says which sequence it refused. */
  "refusal-without-sequence": ["a refusal names its sequence"],
  /** The append stamps its sequence on a copy, so the caller's message carries none. */
  "append-stamps-a-copy": ["sequences are safe"],
  /** The last-rows read stops one row short of the end. */
  "last-read-skips-newest": ["the last rows are the full read's"],
  /** The provider read stops one row short of the end. */
  "provider-read-drops-newest": ["the provider read is the full read from its latest boundary"],
  /** The provider read starts one row after its boundary. */
  "provider-read-drops-oldest": ["the provider read is the full read from its latest boundary"],
  /** truncateHistory clears the whole history whatever its share. */
  "truncation-clears-all": [
    "a truncation removes the oldest rows up to its share and keeps the rest",
  ],
  /** truncateHistory removes one row more than its share (computeTruncationRemoveCount + 1). */
  "truncation-one-too-many": [
    "a truncation removes the oldest rows up to its share and keeps the rest",
  ],
  /** truncateHistory reads its share as a percentage: 0.5 removes 0.5% of the tokens. */
  "truncation-share-as-percent": [
    "a truncation removes the oldest rows up to its share and keeps the rest",
  ],
  /** appendToHistory stores each appended row with a 400-character part nobody wrote. */
  "append-stores-padding": ["an append reads back"],
  /**
   * appendToHistory stores a row's later parts swapped. The first part and every weight stay as
   * written, so only a read-back of the whole row sees it.
   */
  "append-swaps-later-parts": ["an append reads back"],
  /**
   * Not a service bug: the test itself writes boundaries with LATER_PARTS too, the heavier row
   * form WEIGHT_RATIO's check exists to report. Every stored field reads back as written, so a
   * heavier row the service stores by mistake fails "an append reads back" first.
   */
  "boundaries-with-later-parts": ["a truncation's rows keep WEIGHT_RATIO"],
  /** truncateAfterMessage cuts at the row before its target. */
  "edit-cuts-one-early": [
    "an edit keeps the rows before its target",
    "a removal of a row removes it",
  ],
} as const;
type Bug = keyof typeof BUGS;
const BUG: Bug = "floor-write-lost";

type Backend = "a" | "b";
const BACKENDS: readonly Backend[] = ["a", "b"];

/**
 * What an older build may have left on disk, after the oracle's grammar: chat.jsonl rows r0, r1,
 * r2 at sequences 0, `odd`, 2, where `odd` is one of the grammar's sequence forms, or one of the
 * other states it names.
 */
const ODD_SEQUENCES = {
  "out of order": 5,
  missing: undefined,
  string: "7",
  negative: -1,
  fraction: 2.5,
  "2^53": 2 ** 53,
  "1e300": 1e300,
  null: null,
} as const;
type OddSequence = keyof typeof ODD_SEQUENCES;
const OTHER_STATES = [
  "no files",
  "rows in order",
  "a torn last line",
  "a floor file ahead of the rows",
  "a sealed epoch in the archive",
  "a row one below the maximum",
] as const;
type OldData = OddSequence | (typeof OTHER_STATES)[number];
const OLD_DATA: readonly OldData[] = [
  ...(Object.keys(ODD_SEQUENCES) as OddSequence[]),
  ...OTHER_STATES,
];

interface Files {
  chat?: string[];
  archive?: string[];
  tornTail?: string;
  floorNext?: number;
}

const rowLine = (id: string, sequence: unknown, metadata: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    role: "user",
    parts: [{ type: "text", text: `text ${id}` }],
    metadata: sequence === undefined ? metadata : { ...metadata, historySequence: sequence },
    workspaceId: WS,
  });
const boundaryMetadata = (epoch: number) => ({
  compactionBoundary: true,
  compacted: "user",
  compactionEpoch: epoch,
});

function filesOf(form: OldData): Files {
  if (form in ODD_SEQUENCES) {
    const odd = ODD_SEQUENCES[form as OddSequence];
    return { chat: [rowLine("r0", 0), rowLine("r1", odd), rowLine("r2", 2)] };
  }
  switch (form as (typeof OTHER_STATES)[number]) {
    case "no files":
      return {};
    case "rows in order":
      return { chat: [rowLine("r0", 0), rowLine("r1", 1), rowLine("r2", 2)] };
    case "a torn last line":
      return {
        chat: [rowLine("r0", 0), rowLine("r1", 1)],
        tornTail: rowLine("r2", 2).slice(0, 40),
      };
    case "a floor file ahead of the rows":
      return { chat: [rowLine("r0", 0), rowLine("r1", 1)], floorNext: 10 };
    case "a sealed epoch in the archive":
      return {
        archive: [rowLine("r0", 0)],
        chat: [rowLine("r1", 1, boundaryMetadata(1)), rowLine("r2", 2)],
        floorNext: 1,
      };
    case "a row one below the maximum":
      return { chat: [rowLine("r0", 0), rowLine("r1", MAX - 1)] };
  }
}

/** The highest safe non-negative sequence the old data holds, rows and floor (next - 1). */
function highestHeld(files: Files): number {
  const sequences = [...(files.archive ?? []), ...(files.chat ?? [])].map(
    (line) => (JSON.parse(line) as { metadata?: { historySequence?: unknown } }).metadata
  );
  const safe = sequences
    .map((metadata) => metadata?.historySequence)
    .filter(
      (sequence): sequence is number => Number.isSafeInteger(sequence) && Number(sequence) >= 0
    );
  return Math.max(-1, ...safe, (files.floorNext ?? 0) - 1);
}

type Act =
  | { op: "load"; form: OldData }
  | { op: "append" | "append boundary"; on: Backend; id?: string }
  | { op: "append with sequence"; on: Backend; sequence: number; id?: string }
  | { op: "restart"; on: Backend }
  | { op: "deleteMessage"; on: Backend; id: string }
  | { op: "deleteMessages"; on: Backend; ids: string[] }
  | { op: "truncateAfterMessage"; on: Backend; id: string }
  | { op: "truncateHistory"; on: Backend; percentage: number }
  | { op: "read"; on: Backend };

/** A row as a read returns it: the whole stored message, so a round trip compares every field. */
type Row = MuxMessage & { workspaceId?: unknown };
interface Reads {
  full: Row[];
  /** Each full row's tokens, as truncateHistory counts them: what WEIGHT_RATIO bounds. */
  tokens: number[];
  provider: string[];
  last: string[];
}
type Reply =
  | { ok: true; sequence?: unknown; removedIds?: string[]; removedSequences?: number[] }
  | { ok: true; reads: Reads }
  | { err: string };

interface Workspace {
  root: string;
  location: { rootDir: string; getSessionDir: (workspaceId: string) => string };
  files: SessionFiles;
  /** Each backend's in-process mutex, as its own process would have. */
  mutexes: Record<Backend, MutexMap<string>>;
  services: Record<Backend, HistoryService>;
  bug: Bug | undefined;
}

const LAST = 3;

/** The share of the tokens the truncateHistory action asks to remove. */
const TRUNCATION_SHARE = 0.5;
/**
 * The weight ratio truncationBounds assumes. Under the pinned approximate tokenizer the rows this
 * test writes weigh 26 to 52 tokens (a plain append, with its later parts, 45 to 49), and the
 * widest ratio within one history is 49 / 26 ≈ 1.885: old data's `missing` r1 (no sequence)
 * beside a boundary with a two-digit id and sequence.
 * The check asserts it at every truncation it judges ("a truncation's rows keep WEIGHT_RATIO").
 * A heavier row form or a longer id that breaks it fails that check, and replays from its token:
 * the signal to widen WEIGHT_RATIO on purpose, since the bounds no longer hold.
 */
const WEIGHT_RATIO = 2;

/**
 * The truncations the check judged, the ones whose rows broke the weight assumption by each
 * cause, the widest ratio and the lightest row. The test's process reports them as it exits;
 * tear shows the line with --host-stderr, which scripts/test-tear.sh passes.
 */
const judgedTruncations = { judged: 0, overRatio: 0, tooLight: 0, widestRatio: 0, lightest: 0 };
process.on("exit", () => {
  const { judged, overRatio, tooLight, widestRatio, lightest } = judgedTruncations;
  process.stderr.write(
    `history-flow: ${judged} truncations judged; ${overRatio} with a weight ratio over ` +
      `${WEIGHT_RATIO}, ${tooLight} with a row under 2 tokens; widest ratio ` +
      `${widestRatio.toFixed(3)}, lightest row ${lightest} tokens\n`
  );
});

/**
 * The counts of rows a truncation may remove from `n` rows at `share`, when every row weighs at
 * least 2 tokens and at most `ratio` times any other row. truncateHistory documents that it
 * removes about `share` of the tokens from the beginning: the shortest prefix whose tokens S_k
 * reach floor(share × W), W the total. With a the lightest row:
 * - S_(k-1) < share × W. The k - 1 removed rows weigh at least (k - 1) a and the n - k + 1 kept
 *   ones at most (n - k + 1) ratio a, so (1 - share)(k - 1) < share ratio (n - k + 1).
 * - S_k ≥ floor(share × W) > share × W - 1. The k removed rows weigh at most k ratio a and the
 *   n - k kept ones at least (n - k) a, with a ≥ 2, so share (n - k) - 1/2 < (1 - share) ratio k.
 * - share × W ≥ 2 share n ≥ 1 here, so at least one row goes.
 * For share 1/2 and ratio 2: (n - 1) / 3 < k < (2n + 3) / 3. Some history of rows of 26 to 52
 * tokens reaches every count in that window (checked for up to 14 rows), so no check from the
 * weight bound alone is tighter: it catches a truncation far from its share, and one that is a
 * row off only on a few rows.
 */
function truncationBounds(n: number, share: number, ratio: number) {
  const above = (share * n - 1 / 2) / (share + ratio * (1 - share));
  const below = (share * ratio * (n + 1) + 1 - share) / (1 - share + share * ratio);
  return { min: Math.max(1, Math.floor(above) + 1), max: Math.min(n, Math.ceil(below) - 1) };
}

/**
 * truncationBounds for these rows, once the check has asserted its assumption: every row weighs
 * at least 2 tokens and at most WEIGHT_RATIO times another. The tokens come from the weight code
 * the truncation itself uses, so a change there that breaks the assumption fails this check
 * instead of turning the bounds off.
 */
function weightBounds(n: number, tokens: readonly number[]) {
  const lightest = Math.min(...tokens);
  const ratio = lightest > 0 ? Math.max(...tokens) / lightest : Infinity;
  const seen = judgedTruncations;
  seen.lightest = seen.judged === 0 ? lightest : Math.min(seen.lightest, lightest);
  seen.judged += 1;
  seen.widestRatio = Math.max(seen.widestRatio, ratio);
  if (ratio > WEIGHT_RATIO) seen.overRatio += 1;
  if (lightest < 2) seen.tooLight += 1;
  assert(
    tokens.length === n && lightest >= 2 && ratio <= WEIGHT_RATIO,
    "a truncation's rows keep WEIGHT_RATIO",
    `rows of ${tokens.join(", ")} tokens: lightest ${lightest}, ratio ${ratio.toFixed(3)}; ` +
      `the bounds assume at least 2 and at most ${WEIGHT_RATIO}`
  );
  return truncationBounds(n, TRUNCATION_SHARE, WEIGHT_RATIO);
}

/**
 * The numbers a refusal's text names, each as a whole token, so "next sequence is 1e+300" names
 * 1e+300 and no 1, 3 or 0. A copy of numbersIn in tests/oracles/historyLoad.oracle.ts, the rule
 * of its DECISION_WHOLE_NUMBER (2026-12-15); the oracle file cannot be imported here, since
 * importing it registers its Vitest tests.
 */
const numbersIn = (text: string): string[] =>
  text.match(
    /(?<![\p{L}\p{N}_.+-])-?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity|NaN)(?![\p{L}\p{N}_]|\.\p{N})/gu
  ) ?? [];

/** The SessionFiles of the planted bugs that live in the file writes (BUGS). */
function plantedFiles(files: SessionFiles, bug: Bug | undefined): SessionFiles {
  if (bug === "floor-write-lost")
    return {
      ...files,
      writeFileAtomic: (target, data, options) =>
        path.basename(target) === HISTORY_SEQUENCE_FLOOR_FILE_NAME
          ? Promise.resolve()
          : files.writeFileAtomic(target, data, options),
    };
  if (bug === "chat-rewrite-lost")
    return {
      ...files,
      renameSync: (from, to) => {
        if (path.basename(String(to)) !== CHAT_FILE_NAME) files.renameSync(from, to);
      },
    };
  return files;
}

/** The SessionLocks of the planted bugs that live in the write lock (BUGS). */
function plantedLocks(bug: Bug | undefined): Partial<SessionLocks> {
  if (bug === "no-write-lock")
    return {
      acquireProcessFileLock: () =>
        Promise.resolve({
          assertStillOwned: () => Promise.resolve(),
          [Symbol.asyncDispose]: () => Promise.resolve(),
        }),
    };
  return {};
}

/** The HistoryService of the planted bugs that live in the service's results (BUGS). */
class PlantedHistoryService extends HistoryService {
  /** full-read-cached: this backend's last full read. */
  private cachedFull: MuxMessage[] | undefined;

  constructor(
    private readonly bug: Bug,
    private readonly location: Workspace["location"],
    files: SessionFiles,
    locks: SessionLocks
  ) {
    super(location, files, locks);
    if (bug === "truncation-one-too-many") {
      // The one private seam a planted bug uses: the count truncateHistory removes.
      const counted = this as unknown as Record<string, unknown>;
      const real = counted.computeTruncationRemoveCount;
      if (typeof real !== "function")
        throw new Error("truncation-one-too-many: computeTruncationRemoveCount is gone");
      counted.computeTruncationRemoveCount = async (messages: MuxMessage[], share: number) =>
        Math.min(messages.length, ((await real.call(this, messages, share)) as number) + 1);
    }
  }

  override async appendToHistory(workspaceId: string, message: MuxMessage): Promise<Result<void>> {
    if (this.bug === "append-stores-padding")
      message.parts = [...message.parts, { type: "text", text: "x".repeat(400) }];
    if (this.bug === "append-swaps-later-parts" && message.parts.length > 2) {
      const [first, second, third, ...rest] = message.parts;
      message.parts = [first, third, second, ...rest];
    }
    const stamped =
      this.bug === "append-stamps-a-copy"
        ? { ...message, metadata: { ...message.metadata } }
        : message;
    this.cachedFull = undefined;
    if (this.bug === "unsafe-sequence-counts" && message.metadata?.historySequence === undefined) {
      const held: number[] = [];
      await super.iterateFullHistory(workspaceId, "forward", (messages) => {
        for (const each of messages) {
          const sequence = each.metadata?.historySequence;
          if (typeof sequence === "number" && sequence >= 0) held.push(sequence);
        }
      });
      const next = Math.max(-1, ...held) + 1;
      if (!Number.isSafeInteger(next))
        return Err(`Refusing to append historySequence ${next}; it is not a safe integer`);
    }
    const result = await super.appendToHistory(workspaceId, stamped);
    if (this.bug === "refusal-without-sequence" && !result.success)
      return Err("Refusing to append");
    return result;
  }

  override async iterateFullHistory(
    ...args: Parameters<HistoryService["iterateFullHistory"]>
  ): Promise<Result<void>> {
    if (this.bug === "archive-required") {
      const archive = path.join(this.location.getSessionDir(args[0]), CHAT_ARCHIVE_FILE_NAME);
      const present = await fs.access(archive).then(
        () => true,
        () => false
      );
      if (!present) return Err(`Failed to iterate history: no ${CHAT_ARCHIVE_FILE_NAME}`);
    }
    if (this.bug !== "full-read-cached") return super.iterateFullHistory(...args);
    const [workspaceId, direction, visitor] = args;
    if (this.cachedFull === undefined) {
      const rows: MuxMessage[] = [];
      const read = await super.iterateFullHistory(workspaceId, "forward", (messages) => {
        rows.push(...messages);
      });
      if (!read.success) return read;
      this.cachedFull = rows;
    }
    await visitor(direction === "forward" ? this.cachedFull : [...this.cachedFull].reverse());
    return Ok(undefined);
  }

  override async deleteMessage(workspaceId: string, messageId: string): Promise<Result<void>> {
    if (this.bug === "delete-reports-without-removing") return Ok(undefined);
    if (this.bug === "delete-misses-newest") {
      const active = await super.getHistoryFromLatestBoundary(workspaceId);
      if (active.success && active.data.at(-1)?.id === messageId)
        return Err(`Message ${messageId} not found`);
    }
    return super.deleteMessage(workspaceId, messageId);
  }

  override async getLastMessages(workspaceId: string, n: number): Promise<Result<MuxMessage[]>> {
    if (this.bug !== "last-read-skips-newest") return super.getLastMessages(workspaceId, n);
    const result = await super.getLastMessages(workspaceId, n + 1);
    return result.success ? Ok(result.data.slice(0, -1)) : result;
  }

  override async getHistoryFromLatestBoundary(
    ...args: Parameters<HistoryService["getHistoryFromLatestBoundary"]>
  ): Promise<Result<MuxMessage[]>> {
    const result = await super.getHistoryFromLatestBoundary(...args);
    if (!result.success) return result;
    if (this.bug === "provider-read-drops-newest") return Ok(result.data.slice(0, -1));
    if (this.bug === "provider-read-drops-oldest") return Ok(result.data.slice(1));
    return result;
  }

  override async truncateHistory(
    ...args: Parameters<HistoryService["truncateHistory"]>
  ): ReturnType<HistoryService["truncateHistory"]> {
    const [workspaceId, percentage, options] = args;
    const share =
      this.bug === "truncation-clears-all"
        ? 1
        : this.bug === "truncation-share-as-percent"
          ? percentage / 100
          : percentage;
    return super.truncateHistory(workspaceId, share, options);
  }

  override async truncateAfterMessage(
    ...args: Parameters<HistoryService["truncateAfterMessage"]>
  ): ReturnType<HistoryService["truncateAfterMessage"]> {
    const [workspaceId, messageId, ...rest] = args;
    if (this.bug !== "edit-cuts-one-early" && this.bug !== "edit-cuts-at-newest")
      return super.truncateAfterMessage(...args);
    const active = await super.getHistoryFromLatestBoundary(workspaceId);
    const ids = active.success ? active.data.map((each) => each.id) : [];
    const at = ids.indexOf(messageId);
    const cut = this.bug === "edit-cuts-at-newest" ? ids.at(-1) : at > 0 ? ids[at - 1] : messageId;
    return super.truncateAfterMessage(workspaceId, cut ?? messageId, ...rest);
  }
}

function start(workspace: Workspace, on: Backend): HistoryService {
  const locks = {
    ...nodeSessionLocks,
    workspaceFiles: workspace.mutexes[on],
    ...plantedLocks(workspace.bug),
  };
  // The fixed runs run the real class; the subclass only adds the bugs of BUGS.
  return workspace.bug === undefined
    ? new HistoryService(workspace.location, workspace.files, locks)
    : new PlantedHistoryService(workspace.bug, workspace.location, workspace.files, locks);
}

const scrub = (text: string, root: string) => text.split(root).join("<root>");

async function readAll(service: HistoryService): Promise<Reads | { err: string }> {
  const messages: MuxMessage[] = [];
  const iterated = await service.iterateFullHistory(WS, "forward", (batch) => {
    messages.push(...batch);
  });
  if (!iterated.success) return { err: `full read: ${iterated.error}` };
  // The count computeTruncationRemoveCount takes, so the check sees the weights the code sees.
  const tokenizer = await getTokenizerForModel(KNOWN_MODELS.SONNET.id);
  const tokens = await Promise.all(
    messages.map((message) => tokenizer.countTokens(safeStringifyForCounting(message)))
  );
  const provider = await service.getHistoryFromLatestBoundary(WS);
  if (!provider.success) return { err: `provider read: ${provider.error}` };
  const last = await service.getLastMessages(WS, LAST);
  if (!last.success) return { err: `last read: ${last.error}` };
  return {
    // A copy: the snapshot must not change if the service later touches what it returned.
    full: structuredClone(messages),
    tokens,
    provider: provider.data.map((message) => message.id),
    last: last.data.map((message) => message.id),
  };
}

async function writeOldData(workspace: Workspace, files: Files): Promise<void> {
  const dir = workspace.location.getSessionDir(WS);
  if (!files.chat && !files.archive && files.floorNext === undefined) return;
  await fs.mkdir(dir, { recursive: true });
  const joined = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
  if (files.archive)
    await fs.writeFile(path.join(dir, CHAT_ARCHIVE_FILE_NAME), joined(files.archive));
  if (files.chat)
    await fs.writeFile(path.join(dir, CHAT_FILE_NAME), joined(files.chat) + (files.tornTail ?? ""));
  if (files.floorNext !== undefined)
    await fs.writeFile(
      path.join(dir, HISTORY_SEQUENCE_FLOOR_FILE_NAME),
      JSON.stringify({ next: files.floorNext })
    );
}

/**
 * The parts after the first of a plain append, so the read-back check sees past the first part.
 * A boundary keeps one part, as a compaction summary does: three would make it outweigh old
 * data's lightest row more than WEIGHT_RATIO times.
 */
const LATER_PARTS = ["more", "last"];

const message = (id: string, metadata?: Record<string, unknown>, bug?: string): MuxMessage => {
  const boundary = metadata?.compactionBoundary === true;
  const later = boundary && bug !== "boundaries-with-later-parts" ? [] : LATER_PARTS;
  return {
    id,
    role: boundary ? "assistant" : "user",
    parts: [`text ${id}`, ...later].map((text) => ({ type: "text" as const, text })),
    ...(metadata ? { metadata } : {}),
  };
};

type Append = Extract<Act, { op: "append" | "append boundary" | "append with sequence" }>;
/** The message an append writes; the test keeps its own copy to check the read-back. */
const appendedMessage = (action: Append, id: string, bug: string | undefined): MuxMessage =>
  action.op === "append with sequence"
    ? message(id, { historySequence: action.sequence })
    : message(id, action.op === "append boundary" ? boundaryMetadata(2) : undefined, bug);

const outcome = <T>(
  result: { success: true; data: T } | { success: false; error: string },
  root: string,
  ok: (data: T) => Reply
): Reply => (result.success ? ok(result.data) : { err: scrub(result.error, root) });

async function perform(workspace: Workspace, action: Act): Promise<Reply> {
  if (action.op === "load") {
    await writeOldData(workspace, filesOf(action.form));
    for (const on of BACKENDS) workspace.services[on] = start(workspace, on);
    return { ok: true };
  }
  const service = workspace.services[action.on];
  const root = workspace.root;
  switch (action.op) {
    case "append":
    case "append boundary":
    case "append with sequence": {
      const sent = appendedMessage(action, action.id ?? "missing-id", workspace.bug);
      return outcome(await service.appendToHistory(WS, sent), root, () => ({
        ok: true,
        sequence: sent.metadata?.historySequence ?? null,
      }));
    }
    case "restart":
      workspace.services[action.on] = start(workspace, action.on);
      return { ok: true };
    case "deleteMessage":
      return outcome(await service.deleteMessage(WS, action.id), root, () => ({
        ok: true,
        removedIds: [action.id],
      }));
    case "deleteMessages":
      return outcome(await service.deleteMessages(WS, action.ids), root, () => ({
        ok: true,
        removedIds: action.ids,
      }));
    case "truncateAfterMessage":
      return outcome(await service.truncateAfterMessage(WS, action.id), root, (data) => ({
        ok: true,
        removedIds: data.removedMessages.map((removed) => removed.id),
      }));
    case "truncateHistory":
      return outcome(await service.truncateHistory(WS, action.percentage), root, (data) => ({
        ok: true,
        removedSequences: data,
      }));
    case "read": {
      const reads = await readAll(service);
      return "err" in reads ? { err: scrub(reads.err, root) } : { ok: true, reads };
    }
  }
}

const historyHost = host<Workspace, Act, Reply, Record<Backend, Reads | { err: string }>>({
  async open(ctx) {
    const root = await fs.mkdtemp(path.join(ctx.dataDir, "history-"));
    const location = {
      rootDir: root,
      getSessionDir: (workspaceId: string) => path.join(root, "sessions", workspaceId),
    };
    if (ctx.bug !== undefined && !(ctx.bug in BUGS))
      throw new Error(`no planted bug ${ctx.bug}; the bugs are ${Object.keys(BUGS).join(", ")}`);
    const bug = ctx.bug as Bug | undefined;
    const files = plantedFiles(nodeSessionFiles, bug);
    const workspace: Workspace = {
      root,
      location,
      files,
      mutexes: { a: new MutexMap<string>(), b: new MutexMap<string>() },
      services: {} as Record<Backend, HistoryService>,
      bug,
    };
    for (const on of BACKENDS) workspace.services[on] = start(workspace, on);
    return workspace;
  },
  act: (workspace, action) => perform(workspace, action),
  async observe(workspace) {
    return { a: await readAll(workspace.services.a), b: await readAll(workspace.services.b) };
  },
  async close(workspace) {
    await fs.rm(workspace.root, { recursive: true, force: true });
  },
});

interface State {
  loaded: boolean;
  appended: number;
  /** The highest safe sequence the workspace ever held, as far as the test has seen. */
  highest: number;
  /** Every sequence an append took, in reply order. */
  issued: number[];
  /** The appended messages, by id: what the test wrote, and the sequence it took. */
  written: Record<string, { message: MuxMessage; sequence: number }>;
  removedIds: string[];
  removedSequences: number[];
  /** Ids a full read returned, and those of them a later full read did not. */
  seen: string[];
  gone: string[];
  /** The ids the last round appended, which a rollback (deleteMessages) may remove. */
  justAppended: string[];
  roundAppended: string[];
  /** The ids this round's removals failed to remove: each must be gone when the round ends. */
  unremoved: string[];
  /**
   * This round's edits (truncateAfterMessage), split at the target in the full read before the
   * round: the edit must remove the target and every row after it, and keep the rows before it.
   */
  edits: { target: string; before: string[]; from: string[]; ok: boolean }[];
  /**
   * This round's truncations (truncateHistory), with the full read before the round and its
   * rows' tokens: they must remove its oldest rows, as many as truncationBounds allows, and keep
   * the rest.
   */
  truncations: { before: string[]; tokens: number[]; ok: boolean }[];
  /** The boundaries the test appended: the provider read starts at the latest one. */
  boundaries: string[];
  /** This round's removals. */
  roundRemovals: number;
  /** The step the round started in, and the highest sequence held before it. */
  roundStep: number;
  highestBeforeRound: number;
}

const full = (reads: Reads | { err: string }): Row[] => ("err" in reads ? [] : reads.full);

export default test<Act, State, { history: typeof historyHost }>({
  id: "history-flow",
  description: "appends, restarts, removals and reads on one workspace from two backends",
  maxSteps: 12,
  concurrency: 2,
  bug: BUG,
  hosts: { history: historyHost },
  state: () => ({
    loaded: false,
    appended: 0,
    highest: -1,
    issued: [],
    written: {},
    removedIds: [],
    removedSequences: [],
    seen: [],
    gone: [],
    justAppended: [],
    roundAppended: [],
    unremoved: [],
    edits: [],
    truncations: [],
    boundaries: [],
    roundRemovals: 0,
    roundStep: 0,
    highestBeforeRound: -1,
  }),

  choices(w): Choice<Act>[] {
    if (!w.state.loaded) return OLD_DATA.map((form) => choice<Act>({ op: "load", form }));
    // The removals act on the active epoch, the rows the provider read returns: a row that
    // rotation sealed into the archive is no longer theirs to remove.
    const reads = w.snapshots.history.a;
    const targets = "err" in reads ? [] : reads.provider.slice(-3);
    const next = w.state.highest + 1;
    return BACKENDS.flatMap((on): Choice<Act>[] => [
      choice<Act>({ op: "append", on }, 8),
      choice<Act>({ op: "append boundary", on }, 2),
      ...(next <= MAX ? [choice<Act>({ op: "append with sequence", on, sequence: next })] : []),
      ...(w.state.highest >= 0
        ? [choice<Act>({ op: "append with sequence", on, sequence: w.state.highest })]
        : []),
      choice<Act>({ op: "append with sequence", on, sequence: 1e300 }),
      choice<Act>({ op: "restart", on }),
      ...targets.map((id) => choice<Act>({ op: "deleteMessage", on, id })),
      // The app removes several rows at once only to roll back the rows it just appended.
      ...(w.state.justAppended.length > 0
        ? [choice<Act>({ op: "deleteMessages", on, ids: w.state.justAppended })]
        : []),
      ...targets.map((id) => choice<Act>({ op: "truncateAfterMessage", on, id })),
      choice<Act>({ op: "truncateHistory", on, percentage: TRUNCATION_SHARE }),
      choice<Act>({ op: "read", on }, 2),
    ]);
  },

  act(w, action) {
    if (w.state.roundStep !== w.step) {
      w.state.roundStep = w.step;
      w.state.unremoved = [];
      w.state.edits = [];
      w.state.truncations = [];
      w.state.roundRemovals = 0;
      w.state.justAppended = w.state.roundAppended;
      w.state.roundAppended = [];
      w.state.highestBeforeRound = w.state.highest;
      const current = new Set(full(w.snapshots.history.a).map((row) => row.id));
      for (const id of w.state.seen)
        if (!current.has(id) && !w.state.gone.includes(id)) w.state.gone.push(id);
      for (const id of current) if (!w.state.seen.includes(id)) w.state.seen.push(id);
    }
    if (action.op === "load") {
      // Until the old data is on disk every choice is a load, so a round may draw two: the
      // first one wins.
      if (w.state.loaded) return;
      w.state.loaded = true;
      w.state.highest = highestHeld(filesOf(action.form));
      w.state.highestBeforeRound = w.state.highest;
    }
    if (action.op.startsWith("delete") || action.op.startsWith("truncate"))
      w.state.roundRemovals += 1;
    if (action.op === "truncateAfterMessage") {
      const ids = full(w.snapshots.history.a).map((row) => row.id);
      const at = ids.indexOf(action.id);
      w.state.edits.push({
        target: action.id,
        before: ids.slice(0, at),
        from: ids.slice(at),
        ok: false,
      });
    }
    if (action.op === "truncateHistory") {
      const reads = w.snapshots.history.a;
      w.state.truncations.push({
        before: full(reads).map((row) => row.id),
        tokens: "err" in reads ? [] : reads.tokens,
        ok: false,
      });
    }
    if (
      action.op === "append" ||
      action.op === "append boundary" ||
      action.op === "append with sequence"
    ) {
      w.state.appended += 1;
      w.hosts.history.send({ ...action, id: `m${w.state.appended}` });
      return;
    }
    w.hosts.history.send(action);
  },

  reply(w, sent, raw) {
    const action = sent.action;
    const reply = raw as Reply;
    if (action.op === "load" || action.op === "restart") return;
    if (action.op === "read") {
      assert(!("err" in reply), "reads never fail", "err" in reply ? reply.err : "");
      // A read that overlaps the other backend's write sees the files from before it or after
      // it, also inside that backend's rotation (#8725), so it returns no row twice.
      const ids = (reply as { reads: Reads }).reads.full.map((row) => row.id);
      expect(ids.length, "no row twice").toEqual(new Set(ids).size);
      return;
    }
    if (
      action.op === "append" ||
      action.op === "append boundary" ||
      action.op === "append with sequence"
    ) {
      const id = action.id ?? "";
      const exhausted = w.state.highest >= MAX;
      if ("err" in reply) {
        // An explicit sequence is refused when it is unsafe, or not above the highest one held
        // when its append took the lock. Another append of the round that took it first held
        // the lock first, so its reply came first and w.state.highest counts it.
        const explicit = action.op === "append with sequence" ? action.sequence : undefined;
        const justified =
          exhausted ||
          (explicit !== undefined &&
            (!Number.isSafeInteger(explicit) || explicit <= w.state.highest));
        assert(justified, "no brick", `the append of ${id} was refused: ${reply.err}`);
        if (explicit !== undefined && !exhausted) {
          // What historyLoad's refusalOf owes: an unsafe sequence names itself, a stale one
          // names itself and the next sequence, the one above the highest held. Any wording
          // passes that names them as whole numbers.
          const owed = Number.isSafeInteger(explicit)
            ? [explicit, w.state.highest + 1]
            : [explicit];
          const named = numbersIn(reply.err);
          assert(
            owed.every((each) => named.includes(String(each))),
            "a refusal names its sequence",
            `${reply.err} (it owes ${owed.join(" and ")})`
          );
        }
        return;
      }
      const sequence = (reply as { sequence?: unknown }).sequence;
      assert(
        typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0,
        "sequences are safe",
        `${id} took ${String(sequence)}`
      );
      assert(
        sequence > w.state.highestBeforeRound,
        "sequences are fresh",
        `${id} took ${sequence}, but the workspace already held ${w.state.highestBeforeRound}`
      );
      assert(
        !w.state.issued.includes(sequence),
        "sequences are never reissued",
        `${id} took ${sequence}, which an earlier append took`
      );
      w.state.issued.push(sequence);
      w.state.written[id] = { message: appendedMessage(action, id, w.bug), sequence };
      w.state.roundAppended.push(id);
      if (action.op === "append boundary") w.state.boundaries.push(id);
      w.state.highest = Math.max(w.state.highest, sequence);
      return;
    }
    if (action.op === "truncateHistory" && !("err" in reply)) {
      const cut = w.state.truncations.find((each) => !each.ok);
      if (cut) cut.ok = true;
    }
    if (action.op === "truncateAfterMessage" && !("err" in reply)) {
      const edit = w.state.edits.find((each) => each.target === action.id && !each.ok);
      if (edit) edit.ok = true;
    }
    if ("err" in reply) {
      // Another removal of the round may have taken the target first; check judges the rest.
      // deleteMessages removes only rows of the active file (its rollback callers remove rows
      // they just appended), so a row rotation sealed in the meantime may refuse it.
      if (action.op === "deleteMessage" || action.op === "truncateAfterMessage")
        w.state.unremoved.push(action.id);
      return;
    }
    const removed = reply as { removedIds?: string[]; removedSequences?: number[] };
    w.state.removedIds.push(...(removed.removedIds ?? []));
    w.state.removedSequences.push(...(removed.removedSequences ?? []));
  },

  check(w) {
    const { a, b } = w.snapshots.history;
    assert(!("err" in a), "reads never fail", "err" in a ? a.err : "");
    assert(!("err" in b), "reads never fail", "err" in b ? b.err : "");
    expect(b, "backends read alike").toEqual(a);
    const ids = a.full.map((row) => row.id);
    expect(ids.length, "no row twice").toEqual(new Set(ids).size);
    expect(a.last, "the last rows are the full read's").toEqual(ids.slice(-LAST));
    // The active epoch: the full read from its latest boundary on, all of it before the first.
    // The old data holds no durable boundary (its r1 is a user row), so only appended ones count.
    let epoch = 0;
    for (const [at, id] of ids.entries()) if (w.state.boundaries.includes(id)) epoch = at;
    expect(a.provider, "the provider read is the full read from its latest boundary").toEqual(
      ids.slice(epoch)
    );
    const byId = new Map(a.full.map((row) => [row.id, row]));
    for (const [id, { message: wrote, sequence }] of Object.entries(w.state.written)) {
      const removed =
        w.state.removedIds.includes(id) || w.state.removedSequences.includes(sequence);
      const row = byId.get(id);
      if (removed) {
        assert(row === undefined, "a removed row stays removed", `${id} still reads back`);
        continue;
      }
      // The service adds two fields, as _appendToHistoryUnlocked documents: metadata's
      // historySequence (a message without one takes the next) and workspaceId (the row's
      // workspace context). Every other field reads back as the test wrote it.
      expect<unknown>(row, "an append reads back").toEqual({
        ...wrote,
        metadata: { ...wrote.metadata, historySequence: sequence },
        workspaceId: WS,
      });
    }
    for (const id of w.state.gone)
      assert(!byId.has(id), "a removed row stays removed", `${id} came back`);
    for (const id of w.state.unremoved)
      assert(!byId.has(id), "a removal of a row removes it", `the removal of ${id} failed`);
    for (const edit of w.state.edits) {
      if (!edit.ok) continue;
      const kept = edit.from.filter((id) => byId.has(id));
      expect(kept, "an edit removes the rows after its target").toEqual([]);
      // Another removal of the round may take rows before the target too.
      if (w.state.roundRemovals === 1)
        expect(
          edit.before.filter((id) => !byId.has(id)),
          "an edit keeps the rows before its target"
        ).toEqual([]);
    }
    // Judged only as the round's one write: another removal or an append would move the rows.
    if (w.state.roundRemovals === 1 && w.state.roundAppended.length === 0)
      for (const cut of w.state.truncations) {
        if (!cut.ok || cut.before.length === 0) continue;
        const kept = cut.before.filter((id) => byId.has(id));
        const taken = cut.before.length - kept.length;
        const { min, max } = weightBounds(cut.before.length, cut.tokens);
        assert(
          kept.every((id, at) => id === cut.before[taken + at]) && taken >= min && taken <= max,
          "a truncation removes the oldest rows up to its share and keeps the rest",
          `${taken} of ${cut.before.join(",")} removed, kept ${kept.join(",") || "none"}; ` +
            `the share allows ${min} to ${max}`
        );
      }
  },
});
