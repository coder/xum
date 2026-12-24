import * as path from "node:path";
import assert from "@/common/utils/assert";
import { getErrorMessage } from "@/common/utils/errors";
import { z } from "zod";
import { EXPERIMENT_IDS, type ExperimentId } from "@/common/constants/experiments";
import type { Config } from "@/node/config";
import { log } from "@/node/services/log";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import type { MemorySessionContext } from "@/node/services/memoryService";
import { isErrnoWithCode } from "@/node/utils/fs";

/**
 * Session file that holds the memory context and the experiment set of the current context
 * window.
 *
 * Why it exists: AgentSession freezes the memory context (memory index in the memory tool
 * description) per context window. The cache lived
 * only in RAM, so a server restart rebuilt it from memory files that other agents had changed
 * meanwhile. The next request then had a different system prompt or tool list. Anthropic
 * rejected every replayed thinking block with a 400 ("The `system` prompt differs from the one
 * this block was created with"), the repair dropped all earlier thinking, and the prompt cache
 * missed. Seen live after each server upgrade: 20 to 30 workspaces per restart.
 */
export const MEMORY_CONTEXT_FILE_NAME = "memory-context.json";

/** One model's cached memory context and the gates it was built under. */
export interface CachedMemoryContext {
  context: MemorySessionContext | null;
  memoryEnabled: boolean;
  /** Built for a routed turn without Project Trust: memories with project skill provenance withheld. */
  excludesProjectSkillContent?: boolean;
}

// The removed Memory Hot Set experiment left three fields in the file. They are read and
// ignored (files written by older builds hold them) and always written as constants (see
// toFile()).
const CachedMemoryContextSchema = z.object({
  context: z
    .object({
      indexEntries: z.array(z.object({ path: z.string(), description: z.string() })),
      hotMemoriesBlock: z.string().nullable().optional(),
      // Provenance survives a restart: a routed turn's consent gate arms on it.
      carriesProjectSkillContent: z.boolean().optional(),
    })
    .nullable(),
  includesHotMemories: z.boolean().optional(),
  memoryEnabled: z.boolean(),
  hotSetEnabled: z.boolean().optional(),
  // Files written before the field existed were built without exclusion.
  excludesProjectSkillContent: z.boolean().default(false),
});

const MemoryContextFileSchema = z.object({
  version: z.literal(1),
  /** Id of the first history row of the window the contexts belong to. */
  windowKey: z.string().min(1),
  contexts: z.record(z.string(), CachedMemoryContextSchema),
  /** Absent in files from older builds, which drop it on their next save. */
  experiments: z.array(z.string()).optional().catch(undefined),
});

type MemoryContextFile = z.infer<typeof MemoryContextFileSchema>;

const KNOWN_EXPERIMENT_IDS: ReadonlySet<string> = new Set(Object.values(EXPERIMENT_IDS));

function knownExperiments(
  ids: readonly string[] | undefined
): ReadonlySet<ExperimentId> | undefined {
  if (ids == null) return undefined;
  return new Set(ids.filter((id): id is ExperimentId => KNOWN_EXPERIMENT_IDS.has(id)));
}

/** The file form: only the fields the prompt uses (runtime entries also carry scope and relPath). */
function toFile(
  windowKey: string,
  entries: Array<[string, CachedMemoryContext]>,
  experiments: readonly ExperimentId[] | undefined
): MemoryContextFile {
  const data: MemoryContextFile = {
    version: 1,
    windowKey,
    contexts: {},
    ...(experiments ? { experiments: [...experiments] } : {}),
  };
  for (const [modelString, cached] of entries) {
    data.contexts[modelString] = {
      // Downgrade compatibility: an older build reuses a saved context only when it holds the
      // hot set (includesHotMemories) and was built under its Hot Set gate (hotSetEnabled).
      // These constants say "complete, hot set off, no block", so an older build with Hot Set
      // off reuses the context instead of rebuilding it. A rebuild can change the memory
      // index, and Anthropic then rejects the replayed thinking blocks with a 400 (see the
      // header comment).
      includesHotMemories: true,
      memoryEnabled: cached.memoryEnabled,
      hotSetEnabled: false,
      excludesProjectSkillContent: cached.excludesProjectSkillContent === true,
      context:
        cached.context == null
          ? null
          : {
              indexEntries: cached.context.indexEntries.map((entry) => ({
                path: entry.path,
                description: entry.description,
              })),
              hotMemoriesBlock: null,
              ...(cached.context.carriesProjectSkillContent === true
                ? { carriesProjectSkillContent: true }
                : {}),
            },
    };
  }
  return data;
}

/**
 * Loads, saves and discards the memory-context file of one workspace. Saving is an
 * optimization: a failed read or write logs and falls back to a rebuilt context, never fails
 * the turn.
 *
 * File operations run one at a time on a private chain, not under the shared
 * workspaceFileLocks: window boundaries call discard() from paths that can already hold that
 * lock. One AgentSession owns a workspace per process, so the private chain is enough.
 */
export class MemoryContextStore {
  private readonly filePath: string;
  /** Bumped by discard(); loads and saves that started before it are dropped. */
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    config: Config,
    private readonly workspaceId: string,
    /** The session files of the workspace (phase 5). Absent: the Node layer. */
    private readonly files: SessionFiles = nodeSessionFiles
  ) {
    assert(workspaceId.length > 0, "MemoryContextStore requires a workspace id");
    this.filePath = path.join(config.sessionsDir, workspaceId, MEMORY_CONTEXT_FILE_NAME);
  }

  /**
   * The saved window key, contexts by model and experiment set, or null when none is saved, the
   * file is malformed, or discard() ran during the read.
   */
  async load(): Promise<{
    windowKey: string;
    contexts: Map<string, CachedMemoryContext>;
    experiments: ReadonlySet<ExperimentId> | undefined;
  } | null> {
    const generation = this.generation;
    const raw = await this.enqueue("read", async () => {
      try {
        return await this.files.promises.readFile(this.filePath, "utf-8");
      } catch (error) {
        if (isErrnoWithCode(error, "ENOENT")) return null;
        throw error;
      }
    });
    if (raw == null || generation !== this.generation) return null;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      this.warn("Ignoring unparseable", error);
      return null;
    }
    const parsed = MemoryContextFileSchema.safeParse(json);
    if (!parsed.success) {
      this.warn("Ignoring malformed", parsed.error);
      return null;
    }
    const contexts = new Map<string, CachedMemoryContext>();
    for (const [modelString, saved] of Object.entries(parsed.data.contexts)) {
      // Drop the retired Hot Set fields: the runtime entry holds only what the prompt uses.
      contexts.set(modelString, {
        context:
          saved.context == null
            ? null
            : {
                indexEntries: saved.context.indexEntries,
                ...(saved.context.carriesProjectSkillContent === true
                  ? { carriesProjectSkillContent: true }
                  : {}),
              },
        memoryEnabled: saved.memoryEnabled,
        ...(saved.excludesProjectSkillContent ? { excludesProjectSkillContent: true } : {}),
      });
    }
    return {
      windowKey: parsed.data.windowKey,
      contexts,
      experiments: knownExperiments(parsed.data.experiments),
    };
  }

  /** Returns true only when the file now holds these contexts and this experiment set. */
  async save(
    windowKey: string,
    contexts: ReadonlyMap<string, CachedMemoryContext>,
    experiments: ReadonlySet<ExperimentId> | undefined
  ): Promise<boolean> {
    assert(windowKey.length > 0, "MemoryContextStore.save requires a window key");
    const generation = this.generation;
    // Copy now: the caller keeps mutating the map after this returns.
    const entries = [...contexts];
    const experimentIds = experiments && [...experiments];
    const written = await this.enqueue("write", async () => {
      // A window boundary that ran while this write waited owns the file now.
      if (generation !== this.generation) return false;
      await this.files.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      await this.files.writeFileAtomic(
        this.filePath,
        JSON.stringify(toFile(windowKey, entries, experimentIds))
      );
      return true;
    });
    return written === true;
  }

  /** A window boundary: the saved context must not reach the next window. */
  async discard(): Promise<void> {
    this.generation++;
    await this.enqueue("delete", () => this.files.promises.rm(this.filePath, { force: true }));
  }

  /** Run one file operation after the earlier ones; a failure logs and resolves undefined. */
  private enqueue<T>(action: string, operation: () => Promise<T>): Promise<T | undefined> {
    const result = this.queue.then(operation).catch((error: unknown) => {
      this.warn(`Failed to ${action}`, error);
      return undefined;
    });
    this.queue = result.then(() => undefined);
    return result;
  }

  private warn(prefix: string, error: unknown): void {
    log.warn(`${prefix} ${MEMORY_CONTEXT_FILE_NAME}`, {
      workspaceId: this.workspaceId,
      error: getErrorMessage(error),
    });
  }
}
