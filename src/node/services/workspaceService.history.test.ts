import { describe, expect, setSystemTime, test, spyOn } from "bun:test";
import * as fsPromises from "fs/promises";
import path from "path";
import { MAX_STAGED_ATTACHMENT_SIZE_BYTES } from "@/common/constants/stagedAttachments";
import { Err, Ok } from "@/common/types/result";
import type { HistoryService } from "./historyService";
import { createTestHistoryService } from "./testHistoryService";
import { BridgeCallLog } from "./xumToolBridge/bridgeCallLog";
import { InitStateManager } from "./initStateManager";
import { createMuxMessage } from "@/common/types/message";
import { buildStagedAttachmentNotice } from "@/browser/features/ChatInput/stagedAttachments";
import {
  createWorkspaceServiceForTest,
  createWorkspaceServiceHarness,
} from "./workspaceService.testHarness";

describe("WorkspaceService.getHistoryLoadMore", () => {
  test("rejects on a failed page read instead of reporting an exhausted empty page", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "load-more-read-failure";
    try {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "first", { historySequence: 0, timestamp: 1 })
      );
      const workspaceService = createWorkspaceServiceForTest({ config, historyService });
      // A legitimately empty read (nothing older) is still an exhausted page...
      expect(
        await workspaceService.getHistoryLoadMore(workspaceId, { beforeHistorySequence: 0 })
      ).toEqual({ messages: [], nextCursor: null, hasOlder: false });
      // ...but a read failure must not look like one: the client would take `hasOlder: false`
      // as authoritative coverage (and edit-conflict recovery would report the row deleted).
      spyOn(historyService, "getHistoryBoundaryWindow").mockResolvedValueOnce(
        Err("EIO: disk unreadable")
      );
      // eslint-disable-next-line @typescript-eslint/await-thenable -- bun-types mistype .rejects.toThrow as void
      await expect(
        workspaceService.getHistoryLoadMore(workspaceId, { beforeHistorySequence: 0 })
      ).rejects.toThrow(/disk unreadable/);
    } finally {
      await cleanup();
    }
  });
});

// Bash-only: a page's bash cards list the `xum tool` calls they made from the side log.
describe("WorkspaceService.getHistoryLoadMoreWithBridgeCalls", () => {
  test("a page carries the side-log records of its own rows only", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "load-more-bridge-calls";
    try {
      const rows = [
        createMuxMessage("u1", "user", "first", { timestamp: 1 }),
        createMuxMessage("a1", "assistant", "ran bash", { timestamp: 2, toolMode: "bashOnly" }),
        createMuxMessage("u2", "user", "second", { timestamp: 3 }),
        createMuxMessage("a2", "assistant", "ran bash", { timestamp: 4, toolMode: "bashOnly" }),
      ];
      expect((await historyService.appendManyToHistory(workspaceId, rows)).success).toBe(true);
      const sideLog = new BridgeCallLog({ sessionsDir: config.sessionsDir });
      for (const messageId of ["a1", "a2"]) {
        await sideLog.end(
          {
            workspaceId,
            callId: `xumtool-${messageId}`,
            messageId,
            parentToolCallId: "bash-1",
            toolName: "todo_write",
          },
          { input: { todos: [] }, output: { success: true }, ui_only: null, ok: true }
        );
      }
      const workspaceService = createWorkspaceServiceForTest({ config, historyService });
      const full = await historyService.getHistoryFromLatestBoundary(workspaceId);
      if (!full.success) throw new Error(full.error);
      const u2Sequence = full.data[2].metadata?.historySequence;
      if (typeof u2Sequence !== "number") throw new Error("u2 must be sequenced");

      const page = await workspaceService.getHistoryLoadMoreWithBridgeCalls(workspaceId, {
        beforeHistorySequence: u2Sequence,
      });

      expect(page.messages.map((message) => message.type === "message" && message.id)).toEqual([
        "u1",
        "a1",
      ]);
      expect(page.bridgeCalls?.map((call) => call.callId)).toEqual(["xumtool-a1"]);
    } finally {
      await cleanup();
    }
  });
});

describe("WorkspaceService.getHistoryLoadMore windowed pages (#4961)", () => {
  test("pages from the replay window back to the epoch start and falls back when not pageable", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "load-more-windowed";
    try {
      // More rows than a replay window plus one page, alternating turns.
      const rows = Array.from({ length: 3_300 }, (_, i) =>
        createMuxMessage(`m${i}`, i % 2 === 0 ? "user" : "assistant", `text ${i}`, { timestamp: i })
      );
      expect((await historyService.appendManyToHistory(workspaceId, rows)).success).toBe(true);
      const workspaceService = createWorkspaceServiceForTest({ config, historyService });
      const full = await historyService.getHistoryFromLatestBoundary(workspaceId);
      const window = await historyService.getHistoryWindowFromLatestBoundary(workspaceId, {
        maxRows: 2_000,
        maxBytes: 8 * 1024 * 1024,
      });
      if (!full.success || !window.success || window.data.kind !== "window")
        throw new Error("read");
      const windowStart = window.data.messages[0].metadata?.historySequence;
      if (typeof windowStart !== "number") throw new Error("window start must be sequenced");

      // A client that does not opt in keeps today's page: every older row of the epoch.
      const plain = await workspaceService.getHistoryLoadMore(workspaceId, {
        beforeHistorySequence: windowStart,
      });
      expect(plain.messages.length).toBe(windowStart);
      expect(plain.notPageable).toBeUndefined();

      let loaded = window.data.messages.map((m) => m.id);
      let cursor: { beforeHistorySequence: number } | null = { beforeHistorySequence: windowStart };
      let pages = 0;
      while (cursor) {
        const page = await workspaceService.getHistoryLoadMore(workspaceId, cursor, {
          windowed: true,
        });
        expect(page.notPageable).toBeUndefined();
        expect(page.messages.length).toBeLessThanOrEqual(1_000);
        loaded = [...page.messages.map((m) => ("id" in m ? m.id : "")), ...loaded];
        pages++;
        cursor = page.hasOlder ? page.nextCursor : null;
      }
      expect(pages).toBeGreaterThan(1);
      expect(loaded).toEqual(full.data.map((m) => m.id));

      // A cursor row that is gone cannot be paged: the client must do a full replay.
      expect(
        await workspaceService.getHistoryLoadMore(
          workspaceId,
          { beforeHistorySequence: 99_999 },
          { windowed: true }
        )
      ).toEqual({ messages: [], nextCursor: null, hasOlder: false, notPageable: true });
    } finally {
      await cleanup();
    }
  });
});

describe("WorkspaceService.stageAttachment", () => {
  test("waits for workspace init before writing into the workspace", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "stage-attachment-init";
    // Local runtime resolves the execution path to the project dir itself.
    const projectPath = path.join(config.rootDir, "project");
    const workspacePath = projectPath;
    try {
      await fsPromises.mkdir(workspacePath, { recursive: true });
      await config.addWorkspace(projectPath, {
        id: workspaceId,
        name: "stage-attachment-init",
        projectName: "project",
        projectPath,
        runtimeConfig: { type: "local" },
        namedWorkspacePath: workspacePath,
      });

      // Real init manager with init still running: waitForInit blocks until endInit.
      const initStateManager = new InitStateManager(config);
      initStateManager.startInit(workspaceId, projectPath);
      let barrierReached: () => void = () => undefined;
      const barrierReachedGate = new Promise<void>((resolve) => {
        barrierReached = resolve;
      });
      const realWaitForInit = initStateManager.waitForInit.bind(initStateManager);
      const waitForInit = spyOn(initStateManager, "waitForInit").mockImplementation(
        (id, abortSignal) => {
          barrierReached();
          return realWaitForInit(id, abortSignal);
        }
      );
      const workspaceService = createWorkspaceServiceForTest({
        config,
        historyService,
        initStateManager,
      });

      const stagePromise = workspaceService.stageAttachment({
        workspaceId,
        filename: "notes.md",
        mediaType: "text/markdown",
        sizeBytes: 8,
        dataBase64: Buffer.from("markdown").toString("base64"),
      });

      // Staging must block on the init barrier before any workspace write.
      await barrierReachedGate;
      expect(waitForInit).toHaveBeenCalledWith(workspaceId);
      const entriesBeforeInit = await fsPromises.readdir(workspacePath);
      expect(entriesBeforeInit).toEqual([]);

      await initStateManager.endInit(workspaceId, 0);
      const result = await stagePromise;
      expect(result.success).toBe(true);
      if (!result.success) throw new Error(result.error);
      await fsPromises.access(path.join(workspacePath, result.data.stagedPath));
    } finally {
      await cleanup();
    }
  });
});

describe("WorkspaceService.uploadAttachmentChunk", () => {
  test("stages an uploaded file and keeps the upload for a retry", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "stage-upload";
    const projectPath = path.join(config.rootDir, "project");
    try {
      await fsPromises.mkdir(projectPath, { recursive: true });
      await config.addWorkspace(projectPath, {
        id: workspaceId,
        name: workspaceId,
        projectName: "project",
        projectPath,
        runtimeConfig: { type: "local" },
        namedWorkspacePath: projectPath,
      });
      const service = createWorkspaceServiceForTest({ config, historyService });
      const upload = async (offset: number, text: string, uploadId?: string) =>
        service.uploadAttachmentChunk({
          uploadId,
          offset,
          dataBase64: Buffer.from(text).toString("base64"),
        });

      const first = await upload(0, "first ");
      if (!first.success) throw new Error(first.error);
      const { uploadId } = first.data;
      expect((await upload(20, "gap", uploadId)).success).toBe(false);
      expect((await upload(6, "second", uploadId)).success).toBe(true);
      // Sending a chunk again after a lost reply changes nothing.
      expect((await upload(6, "second", uploadId)).success).toBe(true);
      expect((await upload(MAX_STAGED_ATTACHMENT_SIZE_BYTES, "x", uploadId)).success).toBe(false);

      const stage = (sizeBytes: number) =>
        service.stageAttachment({ workspaceId, filename: "big.txt", sizeBytes, uploadId });
      expect((await stage(5)).success).toBe(false);
      const staged = await stage(12);
      if (!staged.success) throw new Error(staged.error);
      const stagedFile = path.join(projectPath, staged.data.stagedPath);
      expect(await fsPromises.readFile(stagedFile, "utf8")).toBe("first second");
      // A client that lost that reply can only retry with the same upload.
      expect((await stage(12)).success).toBe(true);

      setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
      // Any new upload cleans up.
      expect((await upload(0, "next")).success).toBe(true);
      const late = await stage(12);
      expect(late.success ? "" : late.error).toContain("Attach it again");
    } finally {
      setSystemTime();
      await cleanup();
    }
  });

  test("deletes only uploads past their retention when a new one starts", async () => {
    const { config, historyService, cleanup } = await createTestHistoryService();
    try {
      const service = createWorkspaceServiceForTest({ config, historyService });
      const start = async () => {
        const result = await service.uploadAttachmentChunk({ offset: 0, dataBase64: "YQ==" });
        if (!result.success) throw new Error(result.error);
        return result.data.uploadId;
      };
      const uploadsDir = path.join(config.rootDir, "attachment-uploads");
      const [stale, recent] = [await start(), await start()];
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await fsPromises.utimes(path.join(uploadsDir, stale), eightDaysAgo, eightDaysAgo);

      const latest = await start();
      expect((await fsPromises.readdir(uploadsDir)).sort()).toEqual([recent, latest].sort());
    } finally {
      await cleanup();
    }
  });
});

describe("WorkspaceService.setActiveTurnThinkingLevel", () => {
  test("returns accepted:false when the workspace has no session", async () => {
    await using harness = await createWorkspaceServiceHarness();
    const workspaceService = harness.service;
    // No session was ever created for this workspace: nothing is running, so
    // the mid-turn override is a no-op and persisted settings cover the next turn.
    const result = workspaceService.setActiveTurnThinkingLevel("unknown-workspace", "high");
    expect(result).toEqual(Ok({ accepted: false }));
  });
});

describe("WorkspaceService.getLastUserPrompt", () => {
  async function withService(
    seed: (historyService: HistoryService, workspaceId: string) => Promise<void>
  ): Promise<string | null> {
    const { config, historyService, cleanup } = await createTestHistoryService();
    const workspaceId = "last-user-prompt";
    try {
      await seed(historyService, workspaceId);
      const workspaceService = createWorkspaceServiceForTest({ config, historyService });
      const result = await workspaceService.getLastUserPrompt(workspaceId);
      return result?.text ?? null;
    } finally {
      await cleanup();
    }
  }

  test("returns a typed prompt that predates the latest compaction boundary", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "the prompt before compaction", { historySequence: 1 })
      );
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("summary", "assistant", "Compacted summary", {
          historySequence: 2,
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 1,
        })
      );
    });

    expect(prompt).toBe("the prompt before compaction");
  });

  test("skips synthetic and empty user turns", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "typed by the user", { historySequence: 1 })
      );
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u2", "user", "   ", { historySequence: 2 })
      );
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u3", "user", "injected turn", { historySequence: 3, synthetic: true })
      );
    });

    expect(prompt).toBe("typed by the user");
  });

  test("returns null when the workspace has no typed prompt", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("a1", "assistant", "hello", { historySequence: 1 })
      );
    });

    expect(prompt).toBeNull();
  });

  test("prefers the raw slash command over its expanded provider text", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      const message = createMuxMessage("u1", "user", "Expanded skill body sent to the model", {
        historySequence: 1,
      });
      await historyService.appendToHistory(workspaceId, {
        ...message,
        metadata: { ...message.metadata, muxMetadata: { rawCommand: "/compact" } },
      } as typeof message);
    });

    expect(prompt).toBe("/compact");
  });

  test("reconstructs a compaction command's follow-up text", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      const message = createMuxMessage("u1", "user", "Expanded compaction instructions", {
        historySequence: 1,
      });
      await historyService.appendToHistory(workspaceId, {
        ...message,
        metadata: {
          ...message.metadata,
          muxMetadata: {
            type: "compaction-request",
            rawCommand: "/compact",
            parsed: { followUpContent: { text: "then rerun the failing test" } },
          },
        },
      } as typeof message);
    });

    expect(prompt).toBe("/compact\nthen rerun the failing test");
  });

  test("keeps the bare compaction command when the follow-up is the resume sentinel", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      const message = createMuxMessage("u1", "user", "Expanded compaction instructions", {
        historySequence: 1,
      });
      await historyService.appendToHistory(workspaceId, {
        ...message,
        metadata: {
          ...message.metadata,
          muxMetadata: {
            type: "compaction-request",
            rawCommand: "/compact",
            parsed: { followUpContent: { text: "Continue" } },
          },
        },
      } as typeof message);
    });

    expect(prompt).toBe("/compact");
  });

  test("keeps scanning past a staged-attachment notice", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "summarize the attached data", { historySequence: 1 })
      );
      const notice = buildStagedAttachmentNotice([
        {
          kind: "staged",
          id: "csv-1",
          filename: "data.csv",
          mediaType: "text/csv",
          sizeBytes: 34,
          stagedPath: ".mux/user-attachments/id/data.csv",
        },
      ]);
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u2", "user", notice.trimStart(), { historySequence: 2 })
      );
    });

    expect(prompt).toBe("summarize the attached data");
  });

  test("survives a compaction row whose parsed metadata is missing", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      const message = createMuxMessage("u1", "user", "Expanded compaction instructions", {
        historySequence: 1,
      });
      await historyService.appendToHistory(workspaceId, {
        ...message,
        metadata: {
          ...message.metadata,
          muxMetadata: { type: "compaction-request", rawCommand: "/compact" },
        },
      } as unknown as typeof message);
    });

    expect(prompt).toBe("/compact");
  });

  test("keeps scanning past a user row with primitive muxMetadata", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "the older valid prompt", { historySequence: 1 })
      );
      const broken = createMuxMessage("u2", "user", "   ", { historySequence: 2 });
      await historyService.appendToHistory(workspaceId, {
        ...broken,
        metadata: { ...broken.metadata, muxMetadata: "corrupted" },
      } as unknown as typeof broken);
    });

    expect(prompt).toBe("the older valid prompt");
  });

  test("keeps scanning past a user row with malformed parts", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("u1", "user", "the older valid prompt", { historySequence: 1 })
      );
      const broken = createMuxMessage("u2", "user", "ignored", { historySequence: 2 });
      await historyService.appendToHistory(workspaceId, {
        ...broken,
        parts: undefined,
      } as unknown as typeof broken);
    });

    expect(prompt).toBe("the older valid prompt");
  });

  test("returns the newest prompt when several share one reverse-read chunk", async () => {
    const prompt = await withService(async (historyService, workspaceId) => {
      for (const [index, text] of ["oldest prompt", "middle prompt", "newest prompt"].entries()) {
        await historyService.appendToHistory(
          workspaceId,
          createMuxMessage(`u${index}`, "user", text, { historySequence: index + 1 })
        );
      }
    });

    expect(prompt).toBe("newest prompt");
  });
});
