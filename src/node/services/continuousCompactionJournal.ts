import { prepareProviderRequestMessages } from "./turnContextAssembler";
import { addInterruptedSentinel } from "@/browser/utils/messages/modelMessageTransform";
import { applyCacheControl } from "@/common/utils/ai/cacheStrategy";
import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import { CONTINUOUS_COMPACTION_GENERATION_FILE } from "@/constants/continuousCompaction";
import { isDeepStrictEqual } from "node:util";
import { modelMessageSchema, type ModelMessage } from "ai";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { z } from "zod";
import assert from "@/common/utils/assert";
import {
  ContinuousCompactionJournalSchema,
  type ContinuousCompactionJournal,
} from "@/common/orpc/schemas/continuousCompaction";
import { extractPreActivatedToolNames } from "@/common/utils/tools/toolCatalog";
import { toolCallReplayNamespaceOf } from "@/node/utils/messages/toolCallReplayMetadata";
import { prepareMessagesForProvider } from "./messagePipeline";
import type { MuxMessage } from "@/common/types/message";
import { unlockedHistoryScans } from "./unlockedHistoryScans";
import { log } from "./log";

// JSON.stringify otherwise silently drops functions/symbols and coerces binary/URL options.
// Undefined object properties are absent SDK options; undefined array entries are not.
export function exactJson(value: unknown): z.infer<ReturnType<typeof z.json>> {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(exactJson);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, exactJson(v)])
    );
  }
  throw new Error("Continuous prefix contains a non-JSON value");
}

export function stripMessageCacheControl(messages: ModelMessage[]): ModelMessage[] {
  const stripOptions = (options: ModelMessage["providerOptions"]) =>
    options &&
    Object.fromEntries(
      Object.entries(options).map(([provider, values]) => {
        const { cacheControl: _cache, ...rest } = values;
        return [provider, rest];
      })
    );
  return messages.map((message) => ({
    ...message,
    providerOptions: stripOptions(message.providerOptions),
    ...(Array.isArray(message.content)
      ? {
          content: message.content.map((part) => ({
            ...part,
            providerOptions: stripOptions(
              "providerOptions" in part ? part.providerOptions : undefined
            ),
          })),
        }
      : {}),
  })) as ModelMessage[];
}

/**
 * The request's system rows: a swapped prefix keeps them in front of its conversation prefix.
 * Only the leading system section keeps its markers. A later system row (a volatile-tail change
 * placed after the user row) carries the conversation's marker while it is the last message;
 * in the prefix that marker would be a fifth breakpoint beside the tools, the stable block, the
 * prefix end and the newest block.
 */
export function requestSystemPrefix(messages: ModelMessage[]): ModelMessage[] {
  const conversationStart = messages.findIndex((message) => message.role !== "system");
  const leading = conversationStart < 0 ? messages : messages.slice(0, conversationStart);
  const later = conversationStart < 0 ? [] : messages.slice(conversationStart);
  return [
    ...leading,
    ...stripMessageCacheControl(later.filter((message) => message.role === "system")),
  ];
}

export async function rebuildContinuousPrefix(
  journal: ContinuousCompactionJournal,
  workspaceId: string,
  // Provider-copy transform of the durable sources (rejected-row exclusion,
  // untrusted project skill withholding for a routed turn); the journal itself
  // keeps the unfiltered rows.
  prefixRows: (rows: MuxMessage[]) => MuxMessage[] = (rows) => rows
): Promise<ModelMessage[]> {
  const prepared = prepareProviderRequestMessages(
    prefixRows(journal.prefixSourceRows),
    journal.preparation.providerForMessages,
    journal.preparation.effectiveThinkingLevel
  );
  const { deferLoadingToolNames, toolNamesForSentinel, ...preparation } = journal.preparation;
  const deferred = new Set(deferLoadingToolNames);
  // A summarized search result no longer loads its tools, so a transition lists
  // only the deferred tools a retained result still references.
  const referenced = extractPreActivatedToolNames(prepared.providerRequestMessages);
  const messages = await prepareMessagesForProvider({
    ...preparation,
    toolNamesForSentinel: toolNamesForSentinel.filter(
      (name) => !deferred.has(name) || referenced.has(name)
    ),
    workspaceId,
    messagesWithSentinel: addInterruptedSentinel(prepared.providerRequestMessages),
    replayReceiptMessages: prepared.activeContextMessages,
    postCompactionAttachments: journal.postCompactionAttachments,
    deferLoadingToolNames: deferred,
    // The journal keeps the request's options, not its route, so read the namespace off them.
    toolCallReplayNamespace: toolCallReplayNamespaceOf(journal.requestProviderOptions),
  });
  const prefix = stripMessageCacheControl(messages);
  return [
    ...journal.systemPrefix.map((message) => modelMessageSchema.parse(message)),
    ...(journal.cacheEnabled
      ? applyCacheControl(prefix, "anthropic:prefix", journal.preparation.anthropicCacheTtl)
      : prefix),
  ];
}

/** A captured generation plus the exact journal being folded; absence requires an empty slot. */
export interface ContinuousCompactionPublication {
  generation: string | undefined;
  journal?: ContinuousCompactionJournal;
}

/** Publish the receipt before cleanup or lock release can admit a successor. */
export async function publishCompactionFile(
  filePath: string,
  contents: string | Buffer,
  isCurrent: () => boolean,
  files: SessionFiles = nodeSessionFiles,
  onCommitted?: () => void,
  assertStillOwned?: () => Promise<void>
): Promise<boolean> {
  const stagedPath = `${filePath}.continuous-${randomUUID()}`;
  try {
    await files.writeFileAtomic(stagedPath, contents, { mode: 0o600 });
    await unlockedHistoryScans.waitForClose(filePath);
    // Staging can outlive the lock lease; check ownership after that final I/O.
    if (assertStillOwned) await assertStillOwned();
    if (!isCurrent()) return false;
    files.renameSync(stagedPath, filePath);
    try {
      onCommitted?.();
    } catch (error) {
      // An observer cannot undo the rename or turn a committed boundary into a retry.
      log.error("[continuous-compaction] commit observer failed", error);
    }
    // The staged write fsynced its own rename (writeFileAtomic's default); this rename needs
    // the same directory flush to survive a crash (#5344). Best effort, like writeFileAtomic's.
    await files.fsyncParentDirectory(filePath);
    return true;
  } finally {
    await files.promises.rm(stagedPath, { force: true }).catch((error: unknown) => {
      log.warn("[continuous-compaction] staged file cleanup failed", error);
    });
  }
}

/** Owned journal publication/cleanup and history folding share the cross-process history lock. */
export class ContinuousCompactionJournalStore {
  private generation = 0;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    readonly path: string,
    private readonly workspaceId: string,
    private readonly withHistoryLock: <T>(operation: () => Promise<T>) => Promise<T>,
    private readonly files: SessionFiles
  ) {}

  private enqueue<T>(
    operation: () => Promise<T>,
    lock: "history" | "local" = "history"
  ): Promise<T> {
    const result = this.pending.then(() =>
      lock === "history" ? this.withHistoryLock(operation) : operation()
    );
    this.pending = result.catch(() => undefined);
    return result;
  }

  async captureGenerationUnderHistoryLock(): Promise<string | undefined> {
    try {
      // Opaque bytes also fence old work if the file is damaged; fresh capture can proceed.
      const contents = await this.files.promises.readFile(
        path.join(path.dirname(this.path), CONTINUOUS_COMPACTION_GENERATION_FILE)
      );
      return createHash("sha256").update(contents).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  captureGeneration(): Promise<string | undefined> {
    return this.enqueue(() => this.captureGenerationUnderHistoryLock());
  }

  /** Caller already holds the history lock; never re-enter the journal queue here. */
  async advanceGenerationUnderHistoryLock(
    onCommitted?: (generation: string) => undefined,
    assertStillOwned?: () => Promise<void>,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    const generation = randomUUID();
    const committed = await publishCompactionFile(
      path.join(path.dirname(this.path), CONTINUOUS_COMPACTION_GENERATION_FILE),
      generation,
      isCurrent,
      this.files,
      // The cancellation retry must learn its exact frontier at rename, before
      // cleanup or lock release can fail or admit a foreign generation.
      () => onCommitted?.(createHash("sha256").update(generation).digest("hex")),
      assertStillOwned
    );
    return committed;
  }

  advanceGeneration(): Promise<void> {
    return this.enqueue(async () => {
      await this.advanceGenerationUnderHistoryLock();
    });
  }

  private async readUnderHistoryLock(): Promise<ContinuousCompactionJournal | null> {
    try {
      return ContinuousCompactionJournalSchema.parse(
        JSON.parse(await this.files.promises.readFile(this.path, "utf8"))
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async isPublicationCurrentUnderHistoryLock(
    publication: ContinuousCompactionPublication
  ): Promise<boolean> {
    return (
      publication.generation === (await this.captureGenerationUnderHistoryLock()) &&
      isDeepStrictEqual(await this.readUnderHistoryLock(), publication.journal ?? null)
    );
  }

  clear(expected: ContinuousCompactionJournal | undefined): Promise<void> {
    // No receipt means no authority to adopt and erase a successor's journal.
    if (!expected) return this.pending.then(() => undefined);
    return this.enqueue(() => this.clearOwnedUnderHistoryLock(expected));
  }

  private async clearOwnedUnderHistoryLock(expected: ContinuousCompactionJournal): Promise<void> {
    if (isDeepStrictEqual(await this.readUnderHistoryLock(), expected))
      await this.files.promises.rm(this.path, { force: true });
  }

  clearForReset(): Promise<void> {
    // Migration seam: explicit destructive intent retains main's unconditional
    // clearing and synchronous local fence. Exact asynchronous cleanup cannot
    // assume this authority; durable cross-backend reset fencing is separate.
    // Keep the legacy unlink on the local queue: making it acquire the history
    // lock could time out and silently leave cancelled work recoverable. It does
    // not create a directory or fence a foreign producer's future publication.
    this.generation++;
    return this.enqueue(() => this.files.promises.rm(this.path, { force: true }), "local");
  }

  exists(): Promise<boolean> {
    // Ordinary send recovery must not acquire a write lock just to discover no journal exists.
    return this.enqueue(async () => {
      try {
        await this.files.promises.access(this.path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          log.warn("[continuous-compaction] journal unavailable", error);
        return false;
      }
    }, "local");
  }

  private async discardUnusableUnderHistoryLock(): Promise<null> {
    // An unusable journal must not block recovery just because unlink is unavailable.
    await this.files.promises.rm(this.path, { force: true }).catch((error: unknown) => {
      log.warn("[continuous-compaction] unusable journal cleanup failed", error);
    });
    return null;
  }

  read(
    isCurrent: () => boolean = () => true,
    onRead?: (journal: ContinuousCompactionJournal) => void
  ): Promise<ContinuousCompactionJournal | null> {
    const generation = this.generation;
    const current = () => generation === this.generation && isCurrent();
    return this.enqueue(async () => {
      if (!current()) return null;
      let contents: string;
      try {
        contents = await this.files.promises.readFile(this.path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          log.warn("[continuous-compaction] journal unavailable", error);
        return null;
      }
      if (!current()) return null;
      let journal: ContinuousCompactionJournal;
      try {
        journal = ContinuousCompactionJournalSchema.parse(JSON.parse(contents));
      } catch (error) {
        log.warn("[continuous-compaction] discarded invalid journal", error);
        return this.discardUnusableUnderHistoryLock();
      }
      if (journal.publicationGeneration !== (await this.captureGenerationUnderHistoryLock())) {
        return this.discardUnusableUnderHistoryLock();
      }
      if (!current()) return null;
      onRead?.(journal);
      return journal;
    });
  }

  recordFallbackPrefix(
    journal: ContinuousCompactionJournal,
    request: {
      modelString: string;
      prefix: ModelMessage[];
      providerOptions?: Record<string, unknown>;
      system?: string | ModelMessage | ModelMessage[];
    },
    isCurrent: () => boolean,
    onCommitted?: (journal: ContinuousCompactionJournal) => void
  ): Promise<ContinuousCompactionJournal | null> {
    const generation = this.generation;
    const current = () => generation === this.generation && isCurrent();
    return this.enqueue(async () => {
      try {
        if (
          !(await this.isPublicationCurrentUnderHistoryLock({
            generation: journal.publicationGeneration,
            journal,
          })) ||
          !current()
        )
          return null;
        const prefix = request.prefix.map(exactJson);
        const parsedPrefix = prefix.map((message) => modelMessageSchema.parse(message));
        assert(
          isDeepStrictEqual(exactJson(parsedPrefix), prefix),
          "Fallback prefix schema dropped request fields"
        );
        const payload = exactJson({
          ...journal,
          fallbackPrefixes: [...(journal.fallbackPrefixes ?? []), { ...request, prefix }],
        });
        const updated = ContinuousCompactionJournalSchema.parse(payload);
        assert(
          isDeepStrictEqual(exactJson(updated), payload),
          "Fallback journal dropped request fields"
        );
        const committed = await publishCompactionFile(
          this.path,
          JSON.stringify(payload),
          current,
          this.files,
          () => {
            onCommitted?.(updated);
          }
        );
        return committed && current() ? updated : null;
      } catch (error) {
        // Unlike the initial write, this record already describes a consumed request.
        // Failure must keep it available for P1's durable fold or startup recovery.
        log.warn(
          "[continuous-compaction] fallback prefix not swapped: journal update failed",
          error
        );
        return null;
      }
    });
  }

  write(
    journal: ContinuousCompactionJournal,
    prefix: ModelMessage[],
    isCurrent: () => boolean,
    onCommitted?: (journal: ContinuousCompactionJournal) => void
  ): Promise<ContinuousCompactionJournal | null> {
    const generation = this.generation;
    const current = () => generation === this.generation && isCurrent();
    return this.enqueue(async () => {
      try {
        if (
          !(await this.isPublicationCurrentUnderHistoryLock({
            generation: journal.publicationGeneration,
          })) ||
          !current()
        )
          return null;
        let wire: ContinuousCompactionJournal["prefix"];
        try {
          wire = z.array(z.json()).parse(exactJson(prefix));
          const parsed = wire.map((message) => modelMessageSchema.parse(message));
          assert(
            isDeepStrictEqual(exactJson(parsed), wire),
            "Prefix schema dropped request fields"
          );
        } catch {
          wire = undefined;
          // The fallback is allowed only if the pinned source pipeline reproduces the actual wire.
          const rebuilt = await rebuildContinuousPrefix(journal, this.workspaceId);
          assert(
            isDeepStrictEqual(rebuilt, prefix),
            "Prefix cannot be reproduced from journal sources"
          );
        }
        const payload = exactJson({ ...journal, prefix: wire });
        const parsed = ContinuousCompactionJournalSchema.parse(payload);
        assert(
          isDeepStrictEqual(exactJson(parsed), payload),
          "Journal schema dropped request fields"
        );
        const committed = await publishCompactionFile(
          this.path,
          JSON.stringify(payload),
          current,
          this.files,
          () => {
            onCommitted?.(parsed);
          }
        );
        if (committed && !current()) {
          // Ownership can change during staged-file cleanup after the receipt.
          // This initial prefix was never consumed; retire only its exact record.
          await this.clearOwnedUnderHistoryLock(parsed);
          return null;
        }
        return committed ? parsed : null;
      } catch (error) {
        log.warn("[continuous-compaction] prefix not swapped: journal failed", error);
        return null;
      }
    });
  }
}

export interface ContinuousPrefixSwap {
  // Shared with the compactor so consumption survives stream tracker retirement.
  consumed?: boolean;
  prefix: ModelMessage[];
  firstTailToolCallId: string;
  journal: ContinuousCompactionJournal;
  /**
   * The provider-facing prefix carries project skill content kept under
   * Project Trust (rows or loaded-skill attachments). Rebuilt into
   * ModelMessages the rows lose their provenance and the per-step scan sees
   * only tool results, so the swap carries its own verdict for the routed
   * turn's consent gate (PreDispatchConsentGateContext).
   */
  carriesProjectSkillContent?: boolean;
}
