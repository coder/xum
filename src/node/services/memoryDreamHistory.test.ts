import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Tool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createMuxMessage } from "@/common/types/message";
import type { ProjectConfig, ProjectsConfig } from "@/common/types/project";
import { HistoryIndexService } from "@/node/services/historyIndex/historyIndexService";
import { runMemoryConsolidation } from "@/node/services/memoryConsolidation";
import { createDreamHistory } from "@/node/services/memoryDreamHistory";
import { MemoryMetaService } from "@/node/services/memoryMeta";
import { MemoryService, type MemoryScopeContext } from "@/node/services/memoryService";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { mockToolCallOptions } from "@/node/services/tools/testHelpers";

// Real transcripts written by a real HistoryService, read through the real index worker; real
// memory files. Only the model is scripted. a1 and a2 share a project, b1 is in another one.
const projects: ProjectsConfig["projects"] = new Map<string, ProjectConfig>([
  [
    "/repo-a",
    {
      workspaces: [
        { path: "/w/a1", id: "a1", name: "a1" },
        { path: "/w/a2", id: "a2", name: "a2" },
      ],
    },
  ],
  ["/repo-b", { workspaces: [{ path: "/w/b1", id: "b1", name: "b1" }] }],
]);
const LOCK_PATH = "/memories/project/lock.md";

let fixture: Awaited<ReturnType<typeof createTestHistoryService>>;
let index: HistoryIndexService;
let memoryService: MemoryService;
let metaService: MemoryMetaService;
/** a1's rows: the fact as first learned, then the row that superseded it. */
let staleSeq: number;
let newerSeq: number;
const ctx: MemoryScopeContext = {
  runtime: null,
  checkoutCwd: "",
  workspaceId: "a1",
  projectPath: "/repo-a",
};

beforeEach(async () => {
  fixture = await createTestHistoryService();
  index = new HistoryIndexService(
    {
      rootDir: fixture.config.rootDir,
      sessionsDir: fixture.config.sessionsDir,
      loadConfigOrDefault: () => ({ projects }),
    },
    () => true
  );
  for (const [workspaceId, text] of [
    ["a1", "The server lock lives in /tmp/xum.lock."],
    ["a1", "We moved the server lock to /var/run/xum.lock; /tmp is gone."],
    ["b1", "Another project's lock note."],
  ]) {
    const message = createMuxMessage(`${workspaceId}-${text.length}`, "user", text);
    expect((await fixture.historyService.appendToHistory(workspaceId, message)).success).toBe(true);
  }
  const rows = await fixture.historyService.getHistoryFromLatestBoundary("a1");
  if (!rows.success) throw new Error("a1 history");
  [staleSeq, newerSeq] = rows.data.map((row) => row.metadata?.historySequence ?? -1);
  metaService = new MemoryMetaService(fixture.config.rootDir);
  memoryService = new MemoryService(fixture.config, metaService);
});

afterEach(async () => {
  await index.dispose();
  await fixture.cleanup();
});

function dreamHistory(maxSteps = 32) {
  const history = createDreamHistory({
    index,
    workspaceId: ctx.workspaceId,
    projectPath: ctx.projectPath,
    maxSteps,
  });
  if (history == null) throw new Error("expected a history tool");
  return history;
}

async function readRow(tool: Tool, workspaceId: string, item: string) {
  return (await tool.execute!(
    { action: "read", workspace_id: workspaceId, from_item: item, to_item: item },
    mockToolCallOptions
  )) as { success: boolean; source_status?: string; error?: string };
}

describe("dream history tool", () => {
  it("tells what became of each cited row", async () => {
    const { tool } = dreamHistory();
    expect((await readRow(tool, "a1", String(staleSeq))).source_status).toBe("resolved");
    // The index is caught up and has no such row: a reset hid it, or it never existed.
    expect((await readRow(tool, "a1", "999")).source_status).toBe("missing");
    // Another project's row: this run cannot check it, so the dream keeps the citation.
    expect((await readRow(tool, "b1", "0")).source_status).toBe("out_of_scope");
    // No longer in config at all: the workspace was deleted.
    expect((await readRow(tool, "gone", "0")).source_status).toBe("workspace_removed");
  });

  it("lets the run cite every row a range or cursor read returned", async () => {
    const { tool, ledger } = dreamHistory();
    const later = `a1:${newerSeq}`;
    expect(ledger.resolveCitations([later]).ok).toBe(false);
    const read = (await tool.execute!(
      {
        action: "read",
        workspace_id: "a1",
        from_item: String(staleSeq),
        to_item: String(newerSeq),
      },
      mockToolCallOptions
    )) as { success: boolean };
    expect(read.success).toBe(true);
    expect(ledger.resolveCitations([later, `a1:${staleSeq}`]).ok).toBe(true);
    // A row the read did not return stays uncitable.
    expect(ledger.resolveCitations(["a1:999"]).ok).toBe(false);
  });

  it("reads a citation the size cap may have dropped as unchecked, not missing", async () => {
    await index.dispose();
    // A one-byte cap drops every row and leaves a horizon (coverage.indexed_since).
    index = new HistoryIndexService(
      {
        rootDir: fixture.config.rootDir,
        sessionsDir: fixture.config.sessionsDir,
        loadConfigOrDefault: () => ({ projects }),
      },
      () => true,
      { limits: { maxBytes: 1 } }
    );
    const { tool } = dreamHistory();
    expect((await readRow(tool, "a1", String(staleSeq))).source_status).toBe("unchecked");
  });

  it("reads a citation of a cleared row as missing, not as the row that came after", async () => {
    expect((await fixture.historyService.truncateHistory("a1", 1.0)).success).toBe(true);
    const after = createMuxMessage("a1-after", "user", "A new chat after /clear.");
    expect((await fixture.historyService.appendToHistory("a1", after)).success).toBe(true);
    const { tool, ledger } = dreamHistory();
    expect((await readRow(tool, "a1", String(staleSeq))).source_status).toBe("missing");
    expect(ledger.resolveCitations([`a1:${staleSeq}`]).ok).toBe(false);
  });

  it("is absent for a run without a project of its own", () => {
    expect(
      createDreamHistory({ index, workspaceId: "a1", projectPath: "", maxSteps: 32 })
    ).toBeNull();
    expect(
      createDreamHistory({ index, workspaceId: "gone", projectPath: "/repo-a", maxSteps: 32 })
    ).toBeNull();
    expect(
      createDreamHistory({
        index: undefined,
        workspaceId: "a1",
        projectPath: "/repo-a",
        maxSteps: 32,
      })
    ).toBeNull();
  });

  it("spends the run's step budget: calls stop at it, and so does the run", async () => {
    const history = dreamHistory(2);
    expect(history.stopWhen({ steps: [] })).toBe(false);
    expect((await readRow(history.tool, "a1", String(staleSeq))).success).toBe(true);
    expect(history.stopWhen({ steps: [] })).toBe(false);
    expect((await readRow(history.tool, "a1", String(newerSeq))).success).toBe(true);
    expect(history.stopWhen({ steps: [] })).toBe(true);
    expect((await readRow(history.tool, "a1", String(staleSeq))).success).toBe(false);
  });
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const toolCall = (id: string, toolName: string, input: unknown): LanguageModelV3StreamPart => ({
  type: "tool-call",
  toolCallId: id,
  toolName,
  input: JSON.stringify(input),
});
const finish = (unified: "tool-calls" | "stop"): LanguageModelV3StreamPart => ({
  type: "finish",
  finishReason: { unified, raw: unified },
  usage,
});
const say = (text: string): LanguageModelV3StreamPart[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: text },
  { type: "text-end", id: "t" },
];

/** A model that plays `steps` in order, one per model call, then stops. */
function scriptedModel(steps: LanguageModelV3StreamPart[][]): MockLanguageModelV3 {
  let calls = 0;
  return new MockLanguageModelV3({
    doStream: () => {
      const chunks = steps[calls] ?? [...say("done"), finish("stop")];
      calls++;
      return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
    },
  });
}

// Saved as a person does from the Memory tab: an agent's write may add no citation it did not check.
async function seedStaleFact(): Promise<void> {
  const saved = await memoryService.saveFile(
    ctx,
    LOCK_PATH,
    `---\ndescription: Where the server lock lives\nsources: [a1:${staleSeq}]\n---\nThe server lock lives in /tmp/xum.lock.\n`,
    null,
    "user"
  );
  expect(saved.success).toBe(true);
}

async function lockFile(): Promise<string> {
  const read = await memoryService.readFileWithSha(ctx, LOCK_PATH);
  if (!read.success) throw new Error(read.error);
  return read.data.content;
}

function dream(model: MockLanguageModelV3, options: { excludeProjectSkillContent?: boolean } = {}) {
  return runMemoryConsolidation({
    model,
    agentBody: "Consolidate the memory directories.",
    memoryService,
    metaService,
    ctx,
    dryRun: false,
    historyIndex: index,
    ...options,
  });
}

describe("dream source checks", () => {
  it("reads a cited row and a newer one, and corrects the stale fact citing the newer row", async () => {
    await seedStaleFact();
    const model = scriptedModel([
      [
        toolCall("r1", "history", {
          action: "read",
          workspace_id: "a1",
          from_item: String(staleSeq),
          to_item: String(staleSeq),
        }),
        toolCall("r2", "history", {
          action: "read",
          workspace_id: "a1",
          from_item: String(newerSeq),
          to_item: String(newerSeq),
        }),
        finish("tool-calls"),
      ],
      [
        toolCall("e1", "memory", {
          command: "str_replace",
          path: LOCK_PATH,
          old_str: "/tmp/xum.lock",
          new_str: "/var/run/xum.lock",
          sources: [`a1:${newerSeq}`],
        }),
        finish("tool-calls"),
      ],
    ]);

    const result = await dream(model);

    expect(result.streamError).toBeUndefined();
    expect(await lockFile()).toBe(
      `---\ndescription: Where the server lock lives\nsources: [a1:${staleSeq}, a1:${newerSeq}]\n---\nThe server lock lives in /var/run/xum.lock.\n`
    );
    expect(result.ops).toHaveLength(1);
    expect(result.ops[0]).toMatchObject({ command: "str_replace", path: LOCK_PATH, applied: true });
    // The run's transcript is not kept: the op's note is the record of the checks it made.
    expect(result.ops[0].note).toContain(`a1:${staleSeq} read`);
    expect(result.ops[0].note).toContain(`a1:${newerSeq} read (added)`);
  });

  it("gives a run that excludes project skill content no history tool", async () => {
    // Transcript rows can carry project skill content: an untrusted project's run must not read
    // them for its provider, and with no reads it can cite none.
    for (const excludeProjectSkillContent of [false, true]) {
      const model = scriptedModel([[...say("nothing to do"), finish("stop")]]);
      await dream(model, { excludeProjectSkillContent });
      const offered = (model.doStreamCalls[0]?.tools ?? []).map((tool) => tool.name);
      expect(offered.includes("history")).toBe(!excludeProjectSkillContent);
    }
  });

  it("refuses a citation of a row the run did not read", async () => {
    await seedStaleFact();
    const before = await lockFile();
    const model = scriptedModel([
      [
        toolCall("e1", "memory", {
          command: "str_replace",
          path: LOCK_PATH,
          old_str: "/tmp/xum.lock",
          new_str: "/var/run/xum.lock",
          sources: [`a1:${newerSeq}`],
        }),
        finish("tool-calls"),
      ],
    ]);

    const result = await dream(model);

    expect(await lockFile()).toBe(before);
    expect(result.ops).toHaveLength(1);
    expect(result.ops[0].applied).toBe(false);
  });

  it("refuses a citation of a row outside the project, even one it read", async () => {
    await seedStaleFact();
    const before = await lockFile();
    const model = scriptedModel([
      [
        toolCall("r1", "history", {
          action: "read",
          workspace_id: "b1",
          from_item: "0",
          to_item: "0",
        }),
        finish("tool-calls"),
      ],
      [
        toolCall("e1", "memory", {
          command: "str_replace",
          path: LOCK_PATH,
          old_str: "/tmp/xum.lock",
          new_str: "/x",
          sources: ["b1:0"],
        }),
        finish("tool-calls"),
      ],
    ]);

    const result = await dream(model);

    expect(await lockFile()).toBe(before);
    expect(result.ops[0]?.applied).toBe(false);
  });

  // The sources: line is file text: a citation the edit writes there passes the input's check.
  it("checks citations added by rewriting the sources: line as text", async () => {
    await seedStaleFact();
    const before = await lockFile();
    const rewrite = (id: string, cited: string) =>
      toolCall(id, "memory", {
        command: "str_replace",
        path: LOCK_PATH,
        old_str: `sources: [a1:${staleSeq}]`,
        new_str: `sources: [a1:${staleSeq}, ${cited}]`,
      });
    const model = scriptedModel([
      [rewrite("e1", `a1:${newerSeq}, b1:0`), finish("tool-calls")],
      [
        toolCall("r1", "history", {
          action: "read",
          workspace_id: "a1",
          from_item: String(newerSeq),
          to_item: String(newerSeq),
        }),
        finish("tool-calls"),
      ],
      [rewrite("e2", `a1:${newerSeq}`), finish("tool-calls")],
    ]);

    const result = await dream(model);

    expect(result.ops.map((op) => op.applied)).toEqual([false, true]);
    expect(await lockFile()).toBe(
      before.replace(`sources: [a1:${staleSeq}]`, `sources: [a1:${staleSeq}, a1:${newerSeq}]`)
    );
  });

  it("records an unread citation as not checked on an edit of its file", async () => {
    await seedStaleFact();
    const model = scriptedModel([
      [
        toolCall("e1", "memory", {
          command: "str_replace",
          path: LOCK_PATH,
          old_str: "The server lock",
          new_str: "Xum's server lock",
        }),
        finish("tool-calls"),
      ],
    ]);

    const result = await dream(model);

    expect(result.ops[0]).toMatchObject({ applied: true });
    expect(result.ops[0].note).toContain(`a1:${staleSeq} not read`);
  });
});
