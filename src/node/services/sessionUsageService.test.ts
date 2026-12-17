import * as path from "path";
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  SessionUsageService,
  type SessionUsageFile,
  type SessionUsageTokenStatsCacheV1,
} from "./sessionUsageService";
import type { HistoryService } from "./historyService";
import type { Config } from "@/node/config";
import { createMuxMessage } from "@/common/types/message";
import { z } from "zod";
import { SessionUsageFileSchema } from "@/common/orpc/schemas/chatStats";
import { workspace as workspaceApi } from "@/common/orpc/schemas/api";
import {
  getTotalCost,
  sumUsageHistory,
  type ChatUsageDisplay,
} from "@/common/utils/tokens/usageAggregator";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import { normalizeToCanonical } from "@/common/utils/ai/models";
import { createTestHistoryService } from "./testHistoryService";
import { SessionFilesMemory } from "@/node/services/sessionFiles/memorySessionFiles.testHarness";
import { HEADLESS_USAGE_FILE_NAME } from "@/common/constants/paths";
import { workspaceRemovalTombstonePath } from "./workspaceRemoval";
import { existsSync } from "fs";
import * as fs from "fs/promises";

function createUsage(input: number, output: number): ChatUsageDisplay {
  return {
    input: { tokens: input },
    output: { tokens: output },
    cached: { tokens: 0 },
    cacheCreate: { tokens: 0 },
    reasoning: { tokens: 0 },
  };
}

function createUsageWithCosts(
  inputTokens: number,
  outputTokens: number,
  inputCostUsd: number,
  outputCostUsd: number
): ChatUsageDisplay {
  return {
    input: { tokens: inputTokens, cost_usd: inputCostUsd },
    output: { tokens: outputTokens, cost_usd: outputCostUsd },
    cached: { tokens: 0 },
    cacheCreate: { tokens: 0 },
    reasoning: { tokens: 0 },
  };
}

/** Model keys a plain object inherits a value for. */
const PROTOTYPE_MEMBER_KEYS = ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"];

describe("SessionUsageService", () => {
  let service: SessionUsageService;
  let config: Config;
  let historyService: HistoryService;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ config, historyService, cleanup } = await createTestHistoryService());
    service = new SessionUsageService(config, historyService);
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("rollUpUsageIntoParent", () => {
    it("should roll up child usage into parent without changing parent's lastRequest", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";

      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });
      await config.addWorkspace(projectPath, {
        id: childWorkspaceId,
        name: "child-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
        parentWorkspaceId: parentWorkspaceId,
      });

      const parentUsage = createUsage(100, 50);
      await service.recordUsage(parentWorkspaceId, model, parentUsage);
      const before = await service.getSessionUsage(parentWorkspaceId);
      expect(before?.lastRequest).toBeDefined();

      const beforeLastRequest = before!.lastRequest!;

      const childUsageByModel = { [model]: createUsage(7, 3) };
      const rollupResult = await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        childUsageByModel
      );
      expect(rollupResult.didRollUp).toBe(true);

      const after = await service.getSessionUsage(parentWorkspaceId);
      expect(after).toBeDefined();
      expect(after!.byModel[model].input.tokens).toBe(107);
      expect(after!.byModel[model].output.tokens).toBe(53);

      const entry = after!.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(entry.inputTokens).toBe(7);
      expect(entry.outputTokens).toBe(3);
      expect(entry.reasoningTokens).toBe(0);
      expect(entry.cachedTokens).toBe(0);
      expect(entry.cacheCreateTokens).toBe(0);

      // lastRequest is preserved
      expect(after!.lastRequest).toEqual(beforeLastRequest);
    });

    it("should preserve per-category token breakdown in rolledUpFrom", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";
      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      const childUsageByModel = {
        [model]: {
          input: { tokens: 11 },
          output: { tokens: 7 },
          reasoning: { tokens: 5 },
          cached: { tokens: 3 },
          cacheCreate: { tokens: 2 },
        },
      };

      await service.rollUpUsageIntoParent(parentWorkspaceId, childWorkspaceId, childUsageByModel);

      const result = await service.getSessionUsage(parentWorkspaceId);
      expect(result).toBeDefined();

      const entry = result!.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(entry.inputTokens).toBe(11);
      expect(entry.outputTokens).toBe(7);
      expect(entry.reasoningTokens).toBe(5);
      expect(entry.cachedTokens).toBe(3);
      expect(entry.cacheCreateTokens).toBe(2);
      expect(entry.totalTokens).toBe(28);
      expect(entry.contextTokens).toBe(16);
    });

    it("should store enriched RolledUpChildEntry when childMeta is provided", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";
      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      const childUsageByModel = { [model]: createUsage(10, 5) };
      await service.rollUpUsageIntoParent(parentWorkspaceId, childWorkspaceId, childUsageByModel, {
        agentType: "explore",
        model,
      });

      const result = await service.getSessionUsage(parentWorkspaceId);
      expect(result).toBeDefined();

      const entry = result!.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(entry.totalTokens).toBe(15);
      expect(entry.contextTokens).toBe(10);
      expect(entry.agentType).toBe("explore");
      expect(entry.model).toBe(model);
      expect(entry.rolledUpAtMs).toBeGreaterThan(0);
    });

    it("should still be idempotent with enriched entries", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";

      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      const childUsageByModel = { [model]: createUsage(10, 5) };

      const first = await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        childUsageByModel,
        { agentType: "explore", model }
      );
      expect(first.didRollUp).toBe(true);

      const second = await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        childUsageByModel,
        { agentType: "explore", model }
      );
      expect(second.didRollUp).toBe(false);

      const result = await service.getSessionUsage(parentWorkspaceId);
      expect(result).toBeDefined();
      expect(result!.byModel[model].input.tokens).toBe(10);
      expect(result!.byModel[model].output.tokens).toBe(5);

      const entry = result!.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }
      expect(entry.totalTokens).toBe(15);
      expect(entry.contextTokens).toBe(10);
    });

    it("should include totalCostUsd in enriched entry when usage has costs", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";
      const model = "claude-sonnet-4-20250514";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        { [model]: createUsageWithCosts(3, 2, 0.25, 0.5) },
        { agentType: "explore", model }
      );

      const result = await service.getSessionUsage(parentWorkspaceId);
      const entry = result?.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(entry.totalTokens).toBe(5);
      expect(entry.contextTokens).toBe(3);
      expect(entry.totalCostUsd).toBe(0.75);
    });

    it("should omit totalCostUsd when no usage buckets have costs", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";
      const model = "claude-sonnet-4-20250514";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        { [model]: createUsage(3, 2) },
        { agentType: "explore", model }
      );

      const result = await service.getSessionUsage(parentWorkspaceId);
      const entry = result?.rolledUpFrom?.[childWorkspaceId];
      expect(entry).toBeDefined();
      expect(entry).not.toBe(true);
      if (!entry || entry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(entry.totalTokens).toBe(5);
      expect(entry.contextTokens).toBe(3);
      expect(entry.totalCostUsd).toBeUndefined();
    });

    it("should handle backward-compat: existing true entries coexist with enriched", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "new-child-workspace";
      const model = "claude-sonnet-4-20250514";
      const legacyChildWorkspaceId = "legacy-child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });

      const usagePath = path.join(
        path.join(config.sessionsDir, parentWorkspaceId),
        "session-usage.json"
      );
      await fs.mkdir(path.dirname(usagePath), { recursive: true });
      await fs.writeFile(
        usagePath,
        JSON.stringify(
          {
            byModel: {},
            rolledUpFrom: { [legacyChildWorkspaceId]: true },
            version: 1,
          },
          null,
          2
        )
      );

      await service.rollUpUsageIntoParent(
        parentWorkspaceId,
        childWorkspaceId,
        { [model]: createUsage(4, 6) },
        { agentType: "explore", model }
      );

      const result = await service.getSessionUsage(parentWorkspaceId);
      expect(result).toBeDefined();
      expect(result!.rolledUpFrom?.[legacyChildWorkspaceId]).toBe(true);

      const newEntry = result!.rolledUpFrom?.[childWorkspaceId];
      expect(newEntry).toBeDefined();
      expect(newEntry).not.toBe(true);
      if (!newEntry || newEntry === true) {
        throw new Error("Expected an enriched rolledUpFrom entry");
      }

      expect(newEntry.totalTokens).toBe(10);
      expect(newEntry.contextTokens).toBe(4);
      expect(newEntry.agentType).toBe("explore");
      expect(newEntry.model).toBe(model);
    });
    it("rebuilds an unreadable parent ledger from history before rolling up", async () => {
      const model = "claude-sonnet-4-20250514";
      const projectPath = "/tmp/mux-session-usage-test-project";
      await config.addWorkspace(projectPath, {
        id: "parent-rebuild",
        name: "parent-rebuild-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });
      await historyService.appendToHistory(
        "parent-rebuild",
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await fs.writeFile(
        path.join(config.sessionsDir, "parent-rebuild", "session-usage.json"),
        "{ not json"
      );

      await service.rollUpUsageIntoParent("parent-rebuild", "child-rebuild", {
        [model]: createUsage(7, 3),
      });

      const after = JSON.parse(
        await fs.readFile(
          path.join(config.sessionsDir, "parent-rebuild", "session-usage.json"),
          "utf-8"
        )
      ) as { byModel: Record<string, ChatUsageDisplay> };
      expect(after.byModel[model].input.tokens).toBe(107);
    });
  });
  describe("recordUsage", () => {
    it("should accumulate usage for same model (not overwrite)", async () => {
      const workspaceId = "test-workspace";
      const model = "claude-sonnet-4-20250514";
      const usage1 = createUsage(100, 50);
      const usage2 = createUsage(200, 75);

      await service.recordUsage(workspaceId, model, usage1);
      await service.recordUsage(workspaceId, model, usage2);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      expect(result!.byModel[model].input.tokens).toBe(300); // 100 + 200
      expect(result!.byModel[model].output.tokens).toBe(125); // 50 + 75
    });

    it("should track separate usage per model", async () => {
      const workspaceId = "test-workspace";
      const sonnet = createUsage(100, 50);
      const opus = createUsage(500, 200);

      await service.recordUsage(workspaceId, "claude-sonnet-4-20250514", sonnet);
      await service.recordUsage(workspaceId, "claude-opus-4-20250514", opus);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      expect(result!.byModel["claude-sonnet-4-20250514"].input.tokens).toBe(100);
      expect(result!.byModel["claude-opus-4-20250514"].input.tokens).toBe(500);
    });

    it("keeps mixed-model session totals separate while lastRequest follows the latest write", async () => {
      const workspaceId = "test-workspace";
      const parentModel = "openai:gpt-5.2";
      const nestedToolModel = "anthropic:claude-sonnet-4-20250514";
      const parentUsage = createUsage(100, 50);
      const nestedToolUsage = createUsage(40, 10);

      await service.recordUsage(workspaceId, parentModel, parentUsage);
      await service.recordUsage(workspaceId, nestedToolModel, nestedToolUsage);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      expect(result?.byModel[parentModel]).toEqual(parentUsage);
      expect(result?.byModel[nestedToolModel]).toEqual(nestedToolUsage);
      expect(result?.lastRequest?.model).toBe(nestedToolModel);
      expect(result?.lastRequest?.usage).toEqual(nestedToolUsage);
    });

    it("accumulates model keys named after Object.prototype members", async () => {
      const workspaceId = "test-workspace";
      for (const model of PROTOTYPE_MEMBER_KEYS) {
        await service.recordUsage(workspaceId, model, createUsage(1, 1));
        await service.recordUsage(workspaceId, model, createUsage(2, 2));
      }

      const result = await service.getSessionUsage(workspaceId);

      for (const model of PROTOTYPE_MEMBER_KEYS) {
        expect(Object.hasOwn(result!.byModel, model)).toBe(true);
        expect(result!.byModel[model].input.tokens).toBe(3);
      }
    });

    it("should update lastRequest with each recordUsage call", async () => {
      const workspaceId = "test-workspace";
      const usage1 = createUsage(100, 50);
      const usage2 = createUsage(200, 75);

      await service.recordUsage(workspaceId, "claude-sonnet-4-20250514", usage1);
      let result = await service.getSessionUsage(workspaceId);
      expect(result?.lastRequest?.model).toBe("claude-sonnet-4-20250514");
      expect(result?.lastRequest?.usage.input.tokens).toBe(100);

      await service.recordUsage(workspaceId, "claude-opus-4-20250514", usage2);
      result = await service.getSessionUsage(workspaceId);
      expect(result?.lastRequest?.model).toBe("claude-opus-4-20250514");
      expect(result?.lastRequest?.usage.input.tokens).toBe(200);
    });
  });

  describe("recordHeadlessUsage", () => {
    it("refuses writes for a removed workspace (r62)", async () => {
      // A foreign backend's dream/harvest run survives the remover's
      // process-local cancellation; its late usage write must not recreate
      // the deleted session directory.
      const workspaceId = "removed-workspace";
      const tombstonePath = workspaceRemovalTombstonePath(config.rootDir, workspaceId);
      await fs.mkdir(path.dirname(tombstonePath), { recursive: true });
      await fs.writeFile(tombstonePath, JSON.stringify({ workspaceId, removedAt: Date.now() }));

      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        "anthropic:claude-haiku-4-5",
        { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        undefined,
        { analyticsSource: "memory_consolidation" }
      );
      expect(recorded).toBeUndefined();
      const sessionDir = path.join(config.sessionsDir, workspaceId);
      expect(
        await fs.access(sessionDir).then(
          () => true,
          () => false
        )
      ).toBe(false);
    });

    it("accumulates into byModel without replacing lastRequest", async () => {
      const workspaceId = "test-workspace";
      const agentModel = "anthropic:claude-sonnet-4-20250514";
      const statusModel = "anthropic:claude-haiku-4-5";

      // Normal agent turn establishes lastRequest.
      await service.recordUsage(workspaceId, agentModel, createUsage(100, 50));

      // Background status or memory calls must add spend but keep the user's
      // actual last agent request visible in the Costs tab.
      await service.recordHeadlessUsage(workspaceId, statusModel, {
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
      });

      const result = await service.getSessionUsage(workspaceId);
      expect(result?.byModel[statusModel]?.input.tokens).toBe(40);
      expect(result?.byModel[statusModel]?.output.tokens).toBe(10);
      expect(result?.lastRequest?.model).toBe(agentModel);
      expect(result?.lastRequest?.usage.input.tokens).toBe(100);
    });

    it("prices costsIncluded (subscription-covered) usage at $0", async () => {
      const workspaceId = "test-workspace";
      const model = "openai:gpt-5.2";

      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        model,
        { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        undefined,
        { costsIncluded: true }
      );

      expect(recorded?.usage.costsIncluded).toBe(true);
      expect(recorded?.usage.input.tokens).toBe(1000);
      expect(getTotalCost(recorded!.usage)).toBe(0);
    });

    it("appends to the headless-usage sidecar only when an analyticsSource is given", async () => {
      const workspaceId = "test-workspace";
      const model = "anthropic:claude-sonnet-4-20250514";
      const sidecarPath = path.join(
        path.join(config.sessionsDir, workspaceId),
        "headless-usage.jsonl"
      );

      // No analytics source means no sidecar entry.
      await service.recordHeadlessUsage(workspaceId, model, {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      });
      expect(existsSync(sidecarPath)).toBe(false);

      await service.recordHeadlessUsage(
        workspaceId,
        model,
        { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        undefined,
        { analyticsSource: "workspace_status" }
      );
      const lines = (await fs.readFile(sidecarPath, "utf-8")).trim().split("\n");
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(record.source).toBe("workspace_status");
      expect(record.model).toBe(model);
      expect((record.usage as Record<string, unknown>).inputTokens).toBe(40);
    });

    it("still appends the analytics sidecar when the usage ledger is unreadable", async () => {
      const workspaceId = "test-workspace";
      const model = "anthropic:claude-sonnet-4-20250514";
      const sessionDir = path.join(config.sessionsDir, workspaceId);
      await fs.mkdir(sessionDir, { recursive: true });
      // Unreadable ledger (a directory at its path): the read throws, which must
      // not block the sidecar — headless spend has no chat-row fallback.
      await fs.mkdir(path.join(sessionDir, "session-usage.json"));

      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        model,
        { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        undefined,
        { analyticsSource: "workspace_status" }
      );

      // Sidecar callers key their analytics-ingest trigger off the return.
      expect(recorded?.model).toBe(model);
      const sidecarPath = path.join(sessionDir, "headless-usage.jsonl");
      const record = JSON.parse((await fs.readFile(sidecarPath, "utf-8")).trim()) as Record<
        string,
        unknown
      >;
      expect(record.source).toBe("workspace_status");

      // Without a sidecar, a failed ledger write must not report success.
      const ledgerOnlyRecorded = await service.recordHeadlessUsage(workspaceId, model, {
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
      });
      expect(ledgerOnlyRecorded).toBeUndefined();
    });

    it("writes the sidecar before the ledger so a sidecar failure leaves no ledger-only spend", async () => {
      // Ordering contract: the sidecar is the ETL's only replay source, so a
      // crash between the two writes must strand the LEDGER (self-heals via
      // rebuild), never the sidecar. Behavioral proxy: an unwritable sidecar
      // (directory at the path) must abort BEFORE the ledger update.
      const workspaceId = "test-workspace";
      const model = "anthropic:claude-sonnet-4-20250514";
      const sessionDir = path.join(config.sessionsDir, workspaceId);
      await fs.mkdir(path.join(sessionDir, "headless-usage.jsonl"), { recursive: true });

      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        model,
        { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        undefined,
        { analyticsSource: "workspace_status" }
      );

      expect(recorded).toBeUndefined();
      // Ledger untouched: no session-usage.json was created.
      expect(existsSync(path.join(sessionDir, "session-usage.json"))).toBe(false);
    });

    it("resolves mappedToModel aliases for pricing and stamps metadataModel in the sidecar", async () => {
      const workspaceId = "test-workspace";
      const mappedService = new SessionUsageService(config, historyService, () => ({
        mycustom: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          models: [{ id: "my-alias", mappedToModel: "anthropic:claude-sonnet-4-20250514" }],
        },
      }));

      const recorded = await mappedService.recordHeadlessUsage(
        workspaceId,
        "mycustom:my-alias",
        { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        undefined,
        { analyticsSource: "workspace_status" }
      );

      // Priced via the mapped model — the raw custom ID has no pricing entry
      // and would leave cost_usd undefined.
      expect(recorded?.usage.input.cost_usd).toBeGreaterThan(0);

      const sidecarPath = path.join(
        path.join(config.sessionsDir, workspaceId),
        "headless-usage.jsonl"
      );
      const record = JSON.parse((await fs.readFile(sidecarPath, "utf-8")).trim()) as Record<
        string,
        unknown
      >;
      // model keeps the raw ID for attribution; metadataModel carries the
      // resolved alias target for ETL pricing.
      expect(record.model).toBe("mycustom:my-alias");
      expect(record.metadataModel).toBe("anthropic:claude-sonnet-4-20250514");
    });

    it("uses the caller-pinned metadataModel for coder models over live re-resolution", async () => {
      // Dropped-partial sidecar writes happen after the turn's Coder instance
      // may have been removed/retagged by a catalog refresh: the default
      // service config knows nothing about this instance, so live resolution
      // would persist the raw (unpriceable) coder ID.
      const workspaceId = "test-workspace";
      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        "coder:prod-anthropic/claude-sonnet-4-20250514",
        { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        undefined,
        {
          analyticsSource: "aborted_stream",
          skipSessionLedger: true,
          metadataModel: "anthropic:claude-sonnet-4-20250514",
        }
      );

      // Priced via the pinned identity — the raw coder ID has no pricing
      // entry and would leave cost_usd undefined.
      expect(recorded?.model).toBe("anthropic:claude-sonnet-4-20250514");
      expect(recorded?.usage.input.cost_usd).toBeGreaterThan(0);

      const sidecarPath = path.join(
        path.join(config.sessionsDir, workspaceId),
        "headless-usage.jsonl"
      );
      const record = JSON.parse((await fs.readFile(sidecarPath, "utf-8")).trim()) as Record<
        string,
        unknown
      >;
      expect(record.model).toBe("anthropic:claude-sonnet-4-20250514");
      expect(record.metadataModel).toBe("anthropic:claude-sonnet-4-20250514");
    });
  });

  describe("onUsageChanged", () => {
    it("reports every write that changes a workspace's usage, and no read", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";
      const parentId = "notify-parent";
      const childId = "notify-child";
      for (const [id, parentWorkspaceId] of [
        [parentId, undefined],
        [childId, parentId],
      ] as const) {
        await config.addWorkspace(projectPath, {
          id,
          name: id,
          projectName: "test-project",
          projectPath,
          runtimeConfig: { type: "local" },
          parentWorkspaceId,
        });
      }
      const changed: string[] = [];
      service.onUsageChanged((workspaceId) => changed.push(workspaceId));
      const usage = createUsage(10, 5);

      await service.recordInFlightUsage(childId, "step-key", "message-1", model, usage);
      await service.recordUsage(childId, model, usage, { settlesInFlightKey: "step-key" });
      await service.recordInFlightUsage(childId, "dropped-key", "message-2", model, usage);
      await service.discardInFlightUsage(childId, "dropped-key");
      await service.recordHeadlessUsage(childId, model, {
        inputTokens: 3,
        outputTokens: 1,
        totalTokens: 4,
      });
      await service.rollUpUsageIntoParent(parentId, childId, { [model]: usage });
      await service.resetSessionUsage(childId);
      await service.rebuildFromMessages(childId, []);
      expect(changed).toEqual([
        childId,
        childId,
        childId,
        childId,
        childId,
        parentId,
        childId,
        childId,
      ]);

      changed.length = 0;
      await service.getSessionUsage(parentId);
      await service.getOpenSubagentUsage(parentId);
      // The parent's ledger already has this child: the second roll-up writes nothing.
      await service.rollUpUsageIntoParent(parentId, childId, { [model]: usage });
      expect(changed).toEqual([]);
    });

    it("reports a read that repairs an unusable ledger, once", async () => {
      const workspaceId = "notify-repair";
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", {
          model: "claude-sonnet-4-20250514",
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await fs.writeFile(
        path.join(config.sessionsDir, workspaceId, "session-usage.json"),
        "{ invalid json"
      );
      const changed: string[] = [];
      service.onUsageChanged((id) => changed.push(id));

      await service.getSessionUsage(workspaceId);
      // The repaired ledger is usable: the refetch a notification starts writes nothing.
      await service.getSessionUsage(workspaceId);

      expect(changed).toEqual([workspaceId]);
    });

    it("does not report a repair whose rebuilt ledger fails to parse", async () => {
      const workspaceId = "notify-repair-unparseable";
      // Object-valued token fields: the rebuild keeps them, and the parser rejects them.
      const malformedUsage = { inputTokens: { n: 1 }, outputTokens: 50, totalTokens: 150 };
      // History is untrusted on read, so the test writes a shape the types forbid.
      const metadata = {
        model: "claude-sonnet-4-20250514",
        usage: malformedUsage,
      } as unknown as Parameters<typeof createMuxMessage>[3];
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", metadata)
      );
      await fs.writeFile(
        path.join(config.sessionsDir, workspaceId, "session-usage.json"),
        "{ invalid json"
      );
      const changed: string[] = [];
      service.onUsageChanged((id) => changed.push(id));

      const error = await service.getSessionUsage(workspaceId).then(
        () => undefined,
        (readError: unknown) => readError
      );
      expect(String(error)).toContain("a ledger rebuilt from history always parses");

      // A notify here starts a refetch that repairs, fails and notifies again, forever.
      expect(changed).toEqual([]);
    });
  });

  describe("resetSessionUsage", () => {
    it("should replace existing usage with an explicit empty ledger", async () => {
      const workspaceId = "test-workspace";
      const model = "claude-sonnet-4-20250514";

      await service.recordUsage(workspaceId, model, createUsageWithCosts(100, 50, 0.12, 0.08));

      await service.resetSessionUsage(workspaceId, 1_000);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toEqual({ byModel: {}, version: 1, forkedAt: 1_000 });
    });

    it("keeps the fork marker as the fork records its own usage", async () => {
      const workspaceId = "forked-workspace";
      await service.resetSessionUsage(workspaceId, 1_000);
      await service.recordUsage(
        workspaceId,
        "claude-sonnet-4-20250514",
        createUsageWithCosts(100, 50, 0.12, 0.08)
      );

      const result = await service.getSessionUsage(workspaceId);
      expect(result?.forkedAt).toBe(1_000);
      expect(Object.keys(result?.byModel ?? {})).toHaveLength(1);
    });
  });

  describe("setTokenStatsCache", () => {
    it("should persist tokenStatsCache and preserve existing usage fields", async () => {
      const projectPath = "/tmp/mux-session-usage-test-project";
      const model = "claude-sonnet-4-20250514";

      const parentWorkspaceId = "parent-workspace";
      const childWorkspaceId = "child-workspace";

      await config.addWorkspace(projectPath, {
        id: parentWorkspaceId,
        name: "parent-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
      });
      await config.addWorkspace(projectPath, {
        id: childWorkspaceId,
        name: "child-branch",
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
        parentWorkspaceId: parentWorkspaceId,
      });

      // Seed: base usage + rolledUpFrom ledger
      await service.recordUsage(parentWorkspaceId, model, createUsage(100, 50));
      await service.rollUpUsageIntoParent(parentWorkspaceId, childWorkspaceId, {
        [model]: createUsage(7, 3),
      });

      const cache: SessionUsageTokenStatsCacheV1 = {
        version: 1,
        computedAt: 123,
        model: "gpt-4",
        tokenizerName: "cl100k",
        history: { messageCount: 2, maxHistorySequence: 42 },
        consumers: [{ name: "User", tokens: 10, percentage: 100 }],
        totalTokens: 10,
        topFilePaths: [{ path: "/tmp/file.ts", tokens: 10 }],
      };

      await service.setTokenStatsCache(parentWorkspaceId, cache);

      const result = await service.getSessionUsage(parentWorkspaceId);
      expect(result).toBeDefined();
      expect(result!.tokenStatsCache).toEqual(cache);
      expect(result!.rolledUpFrom?.[childWorkspaceId]).toBeDefined();

      // Existing usage fields preserved
      expect(result!.byModel[model].input.tokens).toBe(107);
      expect(result!.byModel[model].output.tokens).toBe(53);
      expect(result!.lastRequest).toBeDefined();
    });
  });

  describe("peekTokenStatsCache", () => {
    const workspaceId = "peek-workspace";
    const cache: SessionUsageTokenStatsCacheV1 = {
      version: 1,
      computedAt: 1,
      model: "gpt-4",
      tokenizerName: "approx-4",
      history: { messageCount: 1 },
      consumers: [{ name: "User", tokens: 3, percentage: 100 }],
      totalTokens: 3,
      source: { historyReceipt: "receipt", inputsKey: "inputs" },
    };
    const writeUsageFile = async (contents: string) => {
      const dir = path.join(config.sessionsDir, workspaceId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "session-usage.json"), contents);
    };

    it("returns the persisted cache, source included", async () => {
      await writeUsageFile(JSON.stringify({ byModel: {}, version: 1, tokenStatsCache: cache }));
      expect(await service.peekTokenStatsCache(workspaceId)).toEqual(cache);
    });

    for (const [name, contents] of [
      ["a missing file", null],
      ["corrupt JSON", "{ not json"],
      ["a JSON null file", "null"],
      [
        "a bad cache schema",
        JSON.stringify({ byModel: {}, version: 1, tokenStatsCache: { version: 2 } }),
      ],
    ] as const) {
      it(`returns undefined for ${name} and never rebuilds from history`, async () => {
        // A history row would make the getSessionUsage path rebuild; peek must not.
        await historyService.appendToHistory(workspaceId, createMuxMessage("m", "user", "hi"));
        if (contents !== null) await writeUsageFile(contents);
        const iterateSpy = spyOn(historyService, "iterateFullHistoryUnderLock");
        try {
          expect(await service.peekTokenStatsCache(workspaceId)).toBeUndefined();
          expect(iterateSpy).not.toHaveBeenCalled();
        } finally {
          iterateSpy.mockRestore();
        }
      });
    }
  });

  describe("getOpenSubagentUsage", () => {
    const projectPath = "/tmp/mux-session-usage-test-project";
    const model = "claude-sonnet-4-20250514";

    async function addWorkspace(id: string, parentWorkspaceId?: string): Promise<void> {
      await config.addWorkspace(projectPath, {
        id,
        name: `${id}-branch`,
        projectName: "test-project",
        projectPath,
        runtimeConfig: { type: "local" },
        parentWorkspaceId,
      });
    }

    it("sums open descendants once, skipping rolled-up and unrelated workspaces", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await addWorkspace("grandchild", "child");
      await addWorkspace("removing", "root");
      await addWorkspace("other-root");
      await addWorkspace("other-child", "other-root");

      await service.recordUsage("root", model, createUsageWithCosts(100, 50, 1, 2));
      await service.recordUsage("child", model, createUsageWithCosts(10, 1, 0.1, 0.2));
      await service.recordUsage("grandchild", model, createUsageWithCosts(20, 2, 0.3, 0.4));
      // A removed grandchild rolled into "child": it counts once, through child's ledger.
      await service.rollUpUsageIntoParent("child", "removed-grandchild", {
        [model]: createUsageWithCosts(5, 5, 0.5, 0.5),
      });
      // "removing" is mid-removal: rolled into root but still in config.
      await service.recordUsage("removing", model, createUsageWithCosts(40, 4, 4, 4));
      await service.rollUpUsageIntoParent("root", "removing", {
        [model]: createUsageWithCosts(40, 4, 4, 4),
      });
      await service.recordUsage("other-child", model, createUsageWithCosts(1000, 1000, 9, 9));

      const result = await service.getOpenSubagentUsage("root");

      // One entry per direct child: "child" covers itself and "grandchild".
      expect(Object.keys(result.children)).toEqual(["child"]);
      const subtree = result.children.child;
      expect(subtree.workspaceCount).toBe(2);
      const usage = subtree.byModel[model];
      expect(usage.input.tokens).toBe(10 + 5 + 20);
      expect(usage.output.tokens).toBe(1 + 5 + 2);
      expect(getTotalCost(usage)).toBeCloseTo(0.1 + 0.2 + 0.5 + 0.5 + 0.3 + 0.4, 10);
    });

    it("counts a workspace a task created, and its sub-agents, under its creator", async () => {
      await addWorkspace("root");
      await addWorkspace("created");
      await addWorkspace("created-child", "created");
      // A task(kind: "workspace") target names its creator without a parent.
      await config.editConfig((cfg) => {
        const row = cfg.projects.get(projectPath)?.workspaces.find((w) => w.id === "created");
        if (row != null) row.creatorWorkspaceId = "root";
        return cfg;
      });
      await service.recordUsage("created", model, createUsageWithCosts(10, 1, 0.1, 0.2));
      await service.recordUsage("created-child", model, createUsageWithCosts(20, 2, 0.3, 0.4));

      const result = await service.getOpenSubagentUsage("root");

      expect(Object.keys(result.children)).toEqual(["created"]);
      expect(result.children.created.workspaceCount).toBe(2);
      expect(result.children.created.byModel[model].input.tokens).toBe(30);
    });

    it("drops only the malformed entries of a sub-agent ledger", async () => {
      await addWorkspace("root");
      await addWorkspace("broken", "root");
      await addWorkspace("healthy", "root");
      await service.recordUsage("healthy", model, createUsageWithCosts(10, 1, 0.1, 0.2));
      // Valid JSON with one corrupt model entry: it would fail the IPC output schema and hide
      // every sub-agent's usage with it.
      await fs.mkdir(path.join(config.sessionsDir, "broken"), { recursive: true });
      await fs.writeFile(
        path.join(config.sessionsDir, "broken", "session-usage.json"),
        JSON.stringify({ byModel: { [model]: createUsage(3, 3), "bad:model": null }, version: 1 })
      );

      const result = await service.getOpenSubagentUsage("root");

      expect(Object.keys(result.children).sort()).toEqual(["broken", "healthy"]);
      expect(Object.keys(result.children.broken.byModel)).toEqual([model]);
      expect(result.children.broken.byModel[model].input.tokens).toBe(3);
      expect(result.children.healthy.byModel[model].input.tokens).toBe(10);
    });

    it("keeps a sub-agent ledger with corrupt settled keys, counting no orphaned stream", async () => {
      await addWorkspace("root");
      await addWorkspace("broken", "root");
      await addWorkspace("healthy", "root");
      await service.recordUsage("healthy", model, createUsageWithCosts(10, 1, 0.1, 0.2));
      // The ledger may already count this file: the keys that would say so are unreadable.
      await service.recordInFlightUsage("broken", "orphan", "msg-x", model, createUsage(60, 0));
      service.releaseInFlightUsage("broken", "orphan");
      await fs.writeFile(
        path.join(config.sessionsDir, "broken", "session-usage.json"),
        JSON.stringify({
          byModel: { [model]: createUsage(3, 3) },
          settledInFlightKeys: {},
          version: 1,
        })
      );

      const result = await service.getOpenSubagentUsage("root");

      expect(Object.keys(result.children).sort()).toEqual(["broken", "healthy"]);
      expect(result.children.broken.byModel[model].input.tokens).toBe(3);
      expect(result.children.healthy.byModel[model].input.tokens).toBe(10);
    });

    it("sums a sub-agent ledger whose entry has a null long-context share", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await addWorkspace("grandchild", "child");
      await service.recordUsage("grandchild", model, createUsageWithCosts(10, 1, 0.1, 0.2));
      await fs.mkdir(path.join(config.sessionsDir, "child"), { recursive: true });
      await fs.writeFile(
        path.join(config.sessionsDir, "child", "session-usage.json"),
        JSON.stringify({
          byModel: { [model]: { ...createUsage(3, 3), longContextTokens: null } },
          version: 1,
        })
      );

      const result = await service.getOpenSubagentUsage("root");

      // Both land in the child's subtree, so the sum must merge the repaired entry.
      expect(result.children.child.byModel[model].input.tokens).toBe(13);
    });

    it("rebuilds a missing sub-agent ledger from history without writing it", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await historyService.appendToHistory(
        "child",
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      const ledgerPath = path.join(config.sessionsDir, "child", "session-usage.json");
      await fs.rm(ledgerPath, { force: true });

      const result = await service.getOpenSubagentUsage("root");

      expect(result.children.child.byModel[model].input.tokens).toBe(100);
      expect(existsSync(ledgerPath)).toBe(false);
    });

    it("rebuilds a missing ledger from history when a stream is running", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await historyService.appendToHistory(
        "child",
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await fs.rm(path.join(config.sessionsDir, "child", "session-usage.json"), { force: true });
      await service.recordInFlightUsage("child", "stream-key", "msg2", model, createUsage(7, 0));

      const result = await service.getOpenSubagentUsage("root");

      expect(result.children.child.byModel[model].input.tokens).toBe(107);
    });

    it("still shows a running stream while the sub-agent's history cannot be read", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await service.recordInFlightUsage("child", "stream-key", "msg2", model, createUsage(7, 0));
      const iterateSpy = spyOn(historyService, "iterateFullHistoryUnderLock").mockResolvedValue({
        success: false,
        error: "EIO",
      });
      try {
        const result = await service.getOpenSubagentUsage("root");
        expect(result.children.child.byModel[model].input.tokens).toBe(7);
      } finally {
        iterateSpy.mockRestore();
      }
    });

    it("sums model keys named after Object.prototype members", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await addWorkspace("grandchild", "child");
      const byModel = Object.fromEntries(
        PROTOTYPE_MEMBER_KEYS.map((key) => [key, createUsage(3, 3)])
      );
      for (const id of ["child", "grandchild"]) {
        await fs.mkdir(path.join(config.sessionsDir, id), { recursive: true });
        await fs.writeFile(
          path.join(config.sessionsDir, id, "session-usage.json"),
          JSON.stringify({ byModel, version: 1 })
        );
      }
      await service.recordInFlightUsage(
        "child",
        "stream-key",
        "msg1",
        "valueOf",
        createUsage(7, 0)
      );

      const result = await service.getOpenSubagentUsage("root");

      // The ledger schema drops a "__proto__" key; every other key is summed.
      const subtree = result.children.child.byModel;
      const inputTokens = (key: string) => subtree[key].input.tokens;
      expect(inputTokens("toString")).toBe(6);
      expect(inputTokens("constructor")).toBe(6);
      expect(inputTokens("hasOwnProperty")).toBe(6);
      expect(inputTokens("valueOf")).toBe(13);
    });

    it("counts a running stream of a sub-agent with an empty history and no ledger", async () => {
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await service.recordInFlightUsage("child", "stream-key", "msg1", model, createUsage(7, 0));

      const result = await service.getOpenSubagentUsage("root");

      expect(result.children.child.byModel[model].input.tokens).toBe(7);
    });

    it("counts a stream once when its final message reached history before it settled", async () => {
      // Stream end commits the final message to history, then settles the in-flight key in a
      // separate lock turn: a projection read can run in between.
      await addWorkspace("root");
      await addWorkspace("child", "root");
      await service.recordInFlightUsage("child", "stream-key", "msg1", model, createUsage(60, 0));
      await historyService.appendToHistory(
        "child",
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await fs.rm(path.join(config.sessionsDir, "child", "session-usage.json"), { force: true });

      const result = await service.getOpenSubagentUsage("root");

      expect(result.children.child.byModel[model].input.tokens).toBe(100);
    });

    it("returns nothing for a workspace without sub-agents", async () => {
      await addWorkspace("lonely");
      await service.recordUsage("lonely", model, createUsage(1, 1));

      expect(await service.getOpenSubagentUsage("lonely")).toEqual({ children: {} });
    });
  });

  describe("getSessionUsageBatch", () => {
    it("drops a malformed field of a ledger and keeps the rest", async () => {
      const model = "claude-sonnet-4-20250514";
      await service.recordUsage("good", model, createUsage(5, 5));
      await service.recordUsage("bad", model, createUsage(1, 1));
      const badPath = path.join(config.sessionsDir, "bad", "session-usage.json");
      const bad = JSON.parse(await fs.readFile(badPath, "utf-8")) as Record<string, unknown>;
      await fs.writeFile(badPath, JSON.stringify({ ...bad, lastRequest: null }));

      const result = await service.getSessionUsageBatch(["good", "bad"]);

      // The batch passes its IPC output schema only when no entry is malformed.
      expect(
        z.record(z.string(), SessionUsageFileSchema.optional()).safeParse(result).success
      ).toBe(true);
      expect(result.bad?.lastRequest).toBeUndefined();
      expect(result.bad?.byModel[model].input.tokens).toBe(1);
      expect(result.good?.byModel[model].input.tokens).toBe(5);
    });
  });

  describe("getSessionUsage", () => {
    it("should rebuild from messages when file missing (ENOENT)", async () => {
      const workspaceId = "test-workspace";
      // Seed messages via real historyService
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", {
          model: "claude-sonnet-4-20250514",
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg2", "assistant", "World", {
          model: "claude-sonnet-4-20250514",
          usage: { inputTokens: 200, outputTokens: 75, totalTokens: 275 },
        })
      );

      // Delete session-usage.json but keep session dir (appendToHistory created it)
      const usagePath = path.join(config.sessionsDir, workspaceId, "session-usage.json");
      await fs.rm(usagePath, { force: true });

      const result = await service.getSessionUsage(workspaceId);

      expect(result).toBeDefined();
      // Should have rebuilt and summed the usage
      expect(result!.byModel["claude-sonnet-4-20250514"]).toBeDefined();
    });

    it("counts a stream once when a rebuild ran between its history commit and its settle", async () => {
      const workspaceId = "test-workspace";
      const model = "claude-sonnet-4-20250514";
      await service.recordInFlightUsage(
        workspaceId,
        "stream-key",
        "msg1",
        model,
        createUsage(60, 0)
      );
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );
      await fs.rm(path.join(config.sessionsDir, workspaceId, "session-usage.json"), {
        force: true,
      });
      // The rebuild counts the final message from history and writes the ledger.
      expect((await service.getSessionUsage(workspaceId))?.byModel[model].input.tokens).toBe(100);

      await service.recordUsage(workspaceId, model, createUsage(100, 50), {
        settlesInFlightKey: "stream-key",
      });

      const result = await service.getSessionUsage(workspaceId);
      expect(result?.byModel[model].input.tokens).toBe(100);
      expect(result?.lastRequest?.usage.input.tokens).toBe(100);
    });
  });

  describe("a workspace's own ledger in a wrong shape", () => {
    const workspaceId = "shape-workspace";
    const model = "claude-sonnet-4-20250514";
    const getSessionUsageOutput = workspaceApi.getSessionUsage.output;
    // The ledger holds 100 input tokens, 40 of them rolled up from a removed child; history,
    // which lacks the child, holds 300. A rebuild from history reads 300, a kept ledger 100.
    const ledger = {
      byModel: { [model]: createUsage(100, 0) },
      rolledUpFrom: { child: { totalTokens: 40, rolledUpAtMs: 1 } },
      version: 1,
    };

    const writeLedger = async (raw: unknown) => {
      const dir = path.join(config.sessionsDir, workspaceId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "session-usage.json"), JSON.stringify(raw));
    };
    const inputTokens = (file: { byModel: Record<string, ChatUsageDisplay> } | undefined) =>
      Object.values(file?.byModel ?? {}).reduce((sum, usage) => sum + usage.input.tokens, 0);
    /** What the Costs tab gets: the IPC output schema must accept it. */
    const readThroughIpc = async () => {
      const parsed = getSessionUsageOutput.safeParse(await service.getSessionUsage(workspaceId));
      expect(parsed.error).toBeUndefined();
      return parsed.data;
    };

    beforeEach(async () => {
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", {
          model,
          usage: { inputTokens: 300, outputTokens: 0, totalTokens: 300 },
        })
      );
    });

    const unusable: Array<[string, unknown]> = [
      ["a null byModel", { ...ledger, byModel: null }],
      ["a string byModel", { ...ledger, byModel: "x" }],
      ["an array byModel", { ...ledger, byModel: [] }],
      ["only invalid model entries", { ...ledger, byModel: { a: null, b: 5 } }],
      ["version 2", { ...ledger, version: 2 }],
      ["no version", { byModel: ledger.byModel }],
      ["a JSON null", null],
      ["a JSON array", [ledger]],
    ];
    for (const [name, raw] of unusable) {
      it(`rebuilds a ledger with ${name} from history`, async () => {
        await writeLedger(raw);
        expect(inputTokens(await readThroughIpc())).toBe(300);
        // The repaired ledger is on disk: the next read does not rebuild again.
        const iterateSpy = spyOn(historyService, "iterateFullHistoryUnderLock");
        try {
          expect(inputTokens(await readThroughIpc())).toBe(300);
          expect(iterateSpy).not.toHaveBeenCalled();
        } finally {
          iterateSpy.mockRestore();
        }
      });

      it(`records usage after a ledger with ${name}, keeping the spend history has`, async () => {
        await writeLedger(raw);
        await service.recordUsage(workspaceId, model, createUsage(7, 0));
        expect(inputTokens(await readThroughIpc())).toBe(307);
      });
    }

    const kept = ledger.rolledUpFrom;
    // The third column is the rolledUpFrom a read returns.
    const partlyBad: Array<[string, Record<string, unknown>, SessionUsageFile["rolledUpFrom"]]> = [
      ["a null model entry", { ...ledger, byModel: { ...ledger.byModel, bad: null } }, kept],
      [
        "a model entry in a wrong shape",
        { ...ledger, byModel: { ...ledger.byModel, bad: 5 } },
        kept,
      ],
      ["a null rolledUpFrom", { ...ledger, rolledUpFrom: null }, undefined],
      ["a string rolledUpFrom", { ...ledger, rolledUpFrom: "child" }, undefined],
      ["an array rolledUpFrom", { ...ledger, rolledUpFrom: ["child"] }, undefined],
      [
        "a malformed rolledUpFrom entry",
        { ...ledger, rolledUpFrom: { child: 5 } },
        { child: true },
      ],
      ["a malformed lastRequest", { ...ledger, lastRequest: { model: 1 } }, kept],
      ["a malformed tokenStatsCache", { ...ledger, tokenStatsCache: 5 }, kept],
      ["an object settledInFlightKeys", { ...ledger, settledInFlightKeys: {} }, kept],
      ["a null settledInFlightKeys", { ...ledger, settledInFlightKeys: null }, kept],
      ["non-string settledInFlightKeys", { ...ledger, settledInFlightKeys: [1, 2] }, kept],
    ];
    for (const [name, raw, rolledUpFrom] of partlyBad) {
      // History can be shorter than the ledger (rolled-up children, edited history): a
      // rebuild would lose that spend, so only the bad part is dropped.
      it(`keeps the valid spend of a ledger with ${name}`, async () => {
        await writeLedger(raw);
        const result = await readThroughIpc();
        expect(inputTokens(result)).toBe(100);
        expect(result?.rolledUpFrom).toEqual(rolledUpFrom);
      });

      it(`records usage after a ledger with ${name}, keeping its valid spend`, async () => {
        await writeLedger(raw);
        await service.recordUsage(workspaceId, model, createUsage(7, 0));
        expect(inputTokens(await readThroughIpc())).toBe(107);
      });
    }

    it("keeps the rolled-up children of a partly bad ledger, so a retried roll-up counts once", async () => {
      await config.addWorkspace("/tmp/mux-session-usage-test-project", {
        id: workspaceId,
        name: "shape-branch",
        projectName: "test-project",
        projectPath: "/tmp/mux-session-usage-test-project",
        runtimeConfig: { type: "local" },
      });
      await writeLedger({
        ...ledger,
        byModel: { ...ledger.byModel, bad: null },
        rolledUpFrom: { child: { totalTokens: "40" }, falsy: null },
      });

      const retry = await service.rollUpUsageIntoParent(workspaceId, "child", {
        [model]: createUsage(40, 0),
      });

      expect(retry.didRollUp).toBe(false);
      const result = await readThroughIpc();
      expect(inputTokens(result)).toBe(100);
      // A malformed entry still says the child was counted; a falsy one never did.
      expect(result?.rolledUpFrom).toEqual({ child: true });
    });

    it("keeps the fields a newer Xum stored when it repairs and records", async () => {
      await writeLedger({ ...ledger, byModel: { ...ledger.byModel, bad: null }, future: [1] });

      await service.recordUsage(workspaceId, model, createUsage(7, 0));

      const onDisk = JSON.parse(
        await fs.readFile(path.join(config.sessionsDir, workspaceId, "session-usage.json"), "utf-8")
      ) as Record<string, unknown>;
      expect(onDisk.future).toEqual([1]);
      expect(Object.keys(onDisk.byModel as object)).toEqual([model]);
    });

    it("records a settle once when the repair from history already counts its message", async () => {
      await writeLedger({ ...ledger, byModel: null });

      // msg1 is in history (300 tokens): its settle must not add it again.
      await service.recordUsage(workspaceId, model, createUsage(300, 0), { messageId: "msg1" });
      await service.recordUsage(workspaceId, model, createUsage(7, 0), { messageId: "msg2" });

      expect(inputTokens(await readThroughIpc())).toBe(307);
    });

    it("fails a repair while the in-flight files cannot be listed", async () => {
      // A file at the directory's path: listing it fails, as an EIO would.
      const inFlightDir = path.join(config.sessionsDir, workspaceId, "session-usage.in-flight");
      await fs.writeFile(inFlightDir, "");
      await writeLedger({ ...ledger, byModel: null });

      const result = await service.getSessionUsage(workspaceId).then(
        () => "resolved",
        () => "rejected"
      );

      expect(result).toBe("rejected");
      const onDisk = JSON.parse(
        await fs.readFile(path.join(config.sessionsDir, workspaceId, "session-usage.json"), "utf-8")
      ) as { byModel: unknown };
      expect(onDisk.byModel).toBeNull();
      await fs.rm(inFlightDir);
      expect(inputTokens(await readThroughIpc())).toBe(300);
    });

    it("fails a repair while an in-flight file cannot be read", async () => {
      // A directory at the file's path: reading it fails, as an EIO would.
      const stuck = path.join(config.sessionsDir, workspaceId, "session-usage.in-flight", "k.json");
      await fs.mkdir(stuck, { recursive: true });
      await writeLedger({ ...ledger, byModel: null });

      const result = await service.getSessionUsage(workspaceId).then(
        () => "resolved",
        () => "rejected"
      );

      expect(result).toBe("rejected");
      await fs.rm(stuck, { recursive: true });
      expect(inputTokens(await readThroughIpc())).toBe(300);
    });

    it("fails a read of an unreadable ledger without rebuilding it", async () => {
      await writeLedger(ledger);
      const readSpy = spyOn(historyService.files.promises, "readFile").mockRejectedValueOnce(
        Object.assign(new Error("EIO"), { code: "EIO" })
      );
      try {
        const result = await service.getSessionUsage(workspaceId).then(
          () => "resolved",
          () => "rejected"
        );
        expect(result).toBe("rejected");
      } finally {
        readSpy.mockRestore();
      }

      // Not rebuilt from history (300): the ledger keeps its rolled-up spend.
      expect(inputTokens(await readThroughIpc())).toBe(100);
    });

    it("keeps a fork's boundary when it rebuilds an unusable ledger", async () => {
      const forkedAt = Date.now() - 1_000;
      // beforeEach's msg1 has no timestamp (the fork's own); this one came from the parent.
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("inherited", "assistant", "Hi", {
          model,
          timestamp: forkedAt - 1,
          usage: { inputTokens: 5_000, outputTokens: 0, totalTokens: 5_000 },
        })
      );
      await writeLedger({ byModel: null, forkedAt, version: 1 });

      await service.recordUsage(workspaceId, model, createUsage(7, 0));

      const result = await readThroughIpc();
      expect(inputTokens(result)).toBe(307);
      expect(result?.forkedAt).toBe(forkedAt);
    });

    it("keeps a fork's boundary on a read, even with no rows of its own", async () => {
      const forkedAt = Date.now() - 1_000;
      const inherited = createMuxMessage("inherited", "assistant", "Hi", {
        model,
        timestamp: forkedAt - 1,
        usage: { inputTokens: 5_000, outputTokens: 0, totalTokens: 5_000 },
      });
      const forkOnlyId = "fork-only-inherited";
      await historyService.appendToHistory(forkOnlyId, inherited);
      await fs.writeFile(
        path.join(config.sessionsDir, forkOnlyId, "session-usage.json"),
        JSON.stringify({ byModel: "x", forkedAt, version: 1 })
      );
      await historyService.appendToHistory(workspaceId, inherited);
      await writeLedger({ byModel: "x", forkedAt, version: 1 });

      const own = getSessionUsageOutput.parse(await service.getSessionUsage(workspaceId));
      const none = getSessionUsageOutput.parse(await service.getSessionUsage(forkOnlyId));

      expect([inputTokens(own), own?.forkedAt]).toEqual([300, forkedAt]);
      expect([inputTokens(none), none?.forkedAt]).toEqual([0, forkedAt]);
    });

    it("fails a repair while history cannot be read, and repairs on the next try", async () => {
      await writeLedger({ ...ledger, byModel: null });
      const iterateSpy = spyOn(historyService, "iterateFullHistoryUnderLock").mockResolvedValue({
        success: false,
        error: "EIO",
      });
      try {
        // An empty history would rebuild to nothing: the write would drop the 300 tokens.
        const result = await service.recordUsage(workspaceId, model, createUsage(7, 0)).then(
          () => "resolved",
          () => "rejected"
        );
        expect(result).toBe("rejected");
      } finally {
        iterateSpy.mockRestore();
      }

      await service.recordUsage(workspaceId, model, createUsage(7, 0));
      expect(inputTokens(await readThroughIpc())).toBe(307);
    });

    describe("with corrupt settled keys", () => {
      const corrupt = { ...ledger, settledInFlightKeys: {} };
      const inFlightDir = () =>
        path.join(config.sessionsDir, workspaceId, "session-usage.in-flight");
      const deadOrphan = JSON.stringify({
        version: 1,
        owner: { pid: 2147483000, id: "dead" },
        messageId: "msg-x",
        model,
        usage: createUsage(60, 0),
        updatedAt: 1,
      });

      it("counts no unreadable in-flight file once it becomes readable", async () => {
        // A directory at the file's path: reading it fails, as an EIO would.
        await fs.mkdir(path.join(inFlightDir(), "stuck.json"), { recursive: true });
        await writeLedger(corrupt);
        await service.recordUsage(workspaceId, model, createUsage(7, 0));

        await fs.rm(path.join(inFlightDir(), "stuck.json"), { recursive: true });
        await fs.writeFile(path.join(inFlightDir(), "stuck.json"), deadOrphan);

        expect(inputTokens(await readThroughIpc())).toBe(107);
      });

      it("still records a running stream's settle while its file is unreadable", async () => {
        await service.recordInFlightUsage(workspaceId, "live", "msg-x", model, createUsage(60, 0));
        await fs.rm(path.join(inFlightDir(), "live.json"));
        await fs.mkdir(path.join(inFlightDir(), "live.json"));
        await writeLedger(corrupt);

        await service.recordUsage(workspaceId, model, createUsage(60, 0), {
          settlesInFlightKey: "live",
        });

        expect(inputTokens(await readThroughIpc())).toBe(160);
      });

      it("fails a read or write while the in-flight files cannot be listed", async () => {
        // A file at the directory's path: listing it fails, as an EIO would.
        await fs.mkdir(path.join(config.sessionsDir, workspaceId), { recursive: true });
        await fs.writeFile(inFlightDir(), "");
        await writeLedger(corrupt);

        const settled = (promise: Promise<unknown>) =>
          promise.then(
            () => "resolved",
            () => "rejected"
          );
        expect(await settled(service.recordUsage(workspaceId, model, createUsage(7, 0)))).toBe(
          "rejected"
        );
        expect(await settled(service.getSessionUsage(workspaceId))).toBe("rejected");
        await config.addWorkspace("/tmp/mux-session-usage-test-project", {
          id: workspaceId,
          name: "shape-branch",
          projectName: "test-project",
          projectPath: "/tmp/mux-session-usage-test-project",
          runtimeConfig: { type: "local" },
        });
        const cache: SessionUsageTokenStatsCacheV1 = {
          version: 1,
          computedAt: 1,
          model,
          tokenizerName: "claude",
          history: { messageCount: 1 },
          consumers: [],
          totalTokens: 0,
        };
        expect(await settled(service.setTokenStatsCache(workspaceId, cache))).toBe("rejected");
        expect(
          await settled(
            service.rollUpUsageIntoParent(workspaceId, "other-child", {
              [model]: createUsage(1, 0),
            })
          )
        ).toBe("rejected");

        // The ledger was neither rebuilt nor written without its markers.
        await fs.rm(inFlightDir());
        await service.recordUsage(workspaceId, model, createUsage(7, 0));
        expect(inputTokens(await readThroughIpc())).toBe(107);
      });

      it("counts no orphaned in-flight file, since the ledger may already hold it", async () => {
        await service.recordInFlightUsage(
          workspaceId,
          "orphan",
          "msg-x",
          model,
          createUsage(60, 0)
        );
        service.releaseInFlightUsage(workspaceId, "orphan");
        await writeLedger(corrupt);

        expect(inputTokens(await readThroughIpc())).toBe(100);
        expect(
          existsSync(
            path.join(config.sessionsDir, workspaceId, "session-usage.in-flight", "orphan.json")
          )
        ).toBe(false);
        await service.recordUsage(workspaceId, model, createUsage(7, 0));
        expect(inputTokens(await readThroughIpc())).toBe(107);
      });

      it("still records a running stream's settle", async () => {
        await service.recordInFlightUsage(workspaceId, "live", "msg-x", model, createUsage(60, 0));
        await writeLedger(corrupt);

        const live = getSessionUsageOutput.parse(
          await service.getSessionUsage(workspaceId, { includeLiveStreams: true })
        );
        expect(inputTokens(live)).toBe(160);
        await service.recordUsage(workspaceId, model, createUsage(60, 0), {
          settlesInFlightKey: "live",
        });
        expect(inputTokens(await readThroughIpc())).toBe(160);
      });
    });
  });

  describe("rebuildFromMessages", () => {
    it("should rebuild from messages when file is corrupted JSON", async () => {
      const workspaceId = "test-workspace";
      // Seed messages via real historyService
      await historyService.appendToHistory(
        workspaceId,
        createMuxMessage("msg1", "assistant", "Hello", {
          model: "claude-sonnet-4-20250514",
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        })
      );

      // Overwrite session-usage.json with corrupted JSON
      const sessionDir = path.join(config.sessionsDir, workspaceId);
      await fs.writeFile(path.join(sessionDir, "session-usage.json"), "{ invalid json");

      const result = await service.getSessionUsage(workspaceId);

      expect(result).toBeDefined();
      // Should have rebuilt from messages
      expect(result!.byModel["claude-sonnet-4-20250514"]).toBeDefined();
      expect(result!.byModel["claude-sonnet-4-20250514"].input.tokens).toBe(100);
    });

    it("should rebuild same-model totals from assistant usage and tool model usages", async () => {
      const workspaceId = "tool-usage-rebuild-workspace";
      const model = "anthropic:claude-sonnet-4-20250514";
      const parentUsage = {
        inputTokens: 140,
        cachedInputTokens: 20,
        outputTokens: 48,
        totalTokens: 188,
      };
      const parentProviderMetadata = {
        anthropic: { cacheCreationInputTokens: 10 },
      };
      const toolUsage = {
        toolName: "nested_tool",
        toolCallId: "tool-call-1",
        timestamp: Date.now(),
        model,
        usage: {
          inputTokens: 70,
          cachedInputTokens: 8,
          outputTokens: 24,
          totalTokens: 94,
        },
        providerMetadata: {
          anthropic: { cacheCreationInputTokens: 4 },
        },
      };

      const assistantMessage = createMuxMessage("msg-tool-usage", "assistant", "Hello", {
        historySequence: 1,
        timestamp: Date.now(),
        model,
        usage: parentUsage,
        providerMetadata: parentProviderMetadata,
      });
      Object.assign((assistantMessage.metadata ??= {}), {
        toolModelUsages: [toolUsage],
      });

      await service.rebuildFromMessages(workspaceId, [assistantMessage]);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      const canonicalModel = normalizeToCanonical(model);
      expect(Object.keys(result?.byModel ?? {})).toEqual([canonicalModel]);

      const expectedParentUsage = createDisplayUsage(parentUsage, model, parentProviderMetadata);
      const expectedToolUsage = createDisplayUsage(
        toolUsage.usage,
        toolUsage.model,
        toolUsage.providerMetadata
      );
      expect(expectedParentUsage).toBeDefined();
      expect(expectedToolUsage).toBeDefined();
      if (!expectedParentUsage || !expectedToolUsage || !result) {
        throw new Error("Expected tool usage rebuild test to compute display usage and result");
      }
      const expectedMergedUsage = sumUsageHistory([expectedParentUsage, expectedToolUsage]);
      expect(expectedMergedUsage).toBeDefined();
      if (!expectedMergedUsage) {
        throw new Error("Expected merged tool usage to be defined");
      }

      expect(result.byModel[canonicalModel]).toEqual(expectedMergedUsage);
      expect(getTotalCost(result.byModel[canonicalModel])).toBeCloseTo(
        getTotalCost(expectedMergedUsage) ?? 0,
        12
      );
    });

    it("rebuilds a legacy multi-step turn at the context tier of its steps", async () => {
      // Haiku 5.5 bills a request at 5x once its prompt passes 100K tokens. This row predates
      // per-request shares: two 85K steps sum to 170K, but its last step is under the threshold.
      const workspaceId = "legacy-tier-rebuild-workspace";
      const model = "anthropic:claude-haiku-5-5";
      const assistantMessage = createMuxMessage("msg-legacy-tier", "assistant", "Hello", {
        historySequence: 1,
        timestamp: Date.now(),
        model,
        usage: { inputTokens: 170_000, outputTokens: 1_000, totalTokens: 171_000 },
        contextUsage: { inputTokens: 85_000, outputTokens: 500, totalTokens: 85_500 },
        stepStartPartIndices: [0, 1],
      });

      await service.rebuildFromMessages(workspaceId, [assistantMessage]);

      const result = await service.getSessionUsage(workspaceId);
      const usage = result?.byModel[normalizeToCanonical(model)];
      expect(usage?.input.cost_usd).toBeCloseTo(170_000 * 0.1e-6, 12);
      expect(usage?.output.cost_usd).toBeCloseTo(1_000 * 0.5e-6, 12);
    });

    it("keys recovered Coder usage by the persisted metadata model", async () => {
      // Recovery runs AFTER mutable instance metadata may have changed: here
      // the custom instance is gone from providers config entirely, so
      // re-resolving the raw coder: model would produce an unresolvable raw
      // key that repricing later strips. The persisted record-time
      // metadataModel must key the bucket instead — for the assistant usage
      // AND the tool usage.
      const workspaceId = "coder-metadata-model-rebuild";
      const rawModel = "coder:prod-anthropic/claude-opus-4-5";
      const metadataModel = "anthropic:claude-opus-4-5";
      const toolUsage = {
        toolName: "nested_tool",
        toolCallId: "tool-call-coder-1",
        timestamp: Date.now(),
        model: rawModel,
        metadataModel,
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      };
      const assistantMessage = createMuxMessage("msg-coder-rebuild", "assistant", "Hello", {
        historySequence: 1,
        timestamp: Date.now(),
        model: rawModel,
        metadataModel,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      });
      Object.assign((assistantMessage.metadata ??= {}), {
        toolModelUsages: [toolUsage],
      });

      await service.rebuildFromMessages(workspaceId, [assistantMessage]);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      expect(Object.keys(result?.byModel ?? {})).toEqual([metadataModel]);
      expect(result?.byModel[metadataModel]?.input.tokens).toBe(130);
      expect(result?.lastRequest?.model).toBe(metadataModel);
    });

    it("skips zero-usage refusal markers but keeps billed refusal usage during rebuild", async () => {
      // Zero-usage model_fallback_refusal entries are analytics-only markers:
      // the live path never records them in the session ledger, so a rebuild
      // must not surface 0-token/$0 Costs rows for models that only refused.
      const workspaceId = "tool-usage-rebuild-skips-zero-refusals";
      const answeringModel = "anthropic:claude-opus-4-5";
      const refusedZeroModel = "anthropic:claude-sonnet-4-20250514";
      const refusedBilledModel = "openai:gpt-5.2";
      const assistantMessage = createMuxMessage("msg-zero-refusal", "assistant", "Hello", {
        historySequence: 1,
        timestamp: Date.now(),
        model: answeringModel,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      });
      Object.assign((assistantMessage.metadata ??= {}), {
        toolModelUsages: [
          {
            toolName: "model_fallback_refusal",
            timestamp: Date.now(),
            model: refusedZeroModel,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          },
          {
            toolName: "model_fallback_refusal",
            timestamp: Date.now(),
            model: refusedBilledModel,
            usage: { inputTokens: 40, outputTokens: 0, totalTokens: 40 },
          },
        ],
      });

      await service.rebuildFromMessages(workspaceId, [assistantMessage]);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      const models = Object.keys(result?.byModel ?? {});
      // Billed refusal usage still merges (live path records it too)…
      expect(models).toContain(normalizeToCanonical(answeringModel));
      expect(models).toContain(normalizeToCanonical(refusedBilledModel));
      // …but the zero-usage marker leaves no ledger entry.
      expect(models).not.toContain(normalizeToCanonical(refusedZeroModel));
    });

    it("should skip malformed tool model usage entries during rebuild", async () => {
      const workspaceId = "tool-usage-rebuild-skips-malformed";
      const sameModel = "openai:gpt-4";
      const otherModel = "anthropic:claude-sonnet-4-20250514";
      const validSameModelToolUsage = {
        toolName: "bash",
        toolCallId: "tool-call-valid-1",
        timestamp: 1_700_000_000_025,
        model: sameModel,
        usage: {
          inputTokens: 36,
          outputTokens: 12,
          totalTokens: 48,
        },
        providerMetadata: {
          openai: { reasoningTokens: 3 },
        },
      };
      const validOtherModelToolUsage = {
        toolName: "nested_tool",
        toolCallId: "tool-call-valid-2",
        timestamp: 1_700_000_000_050,
        model: otherModel,
        usage: {
          inputTokens: 96,
          cachedInputTokens: 10,
          outputTokens: 18,
          totalTokens: 114,
        },
        providerMetadata: {
          anthropic: { cacheCreationInputTokens: 4 },
        },
      };

      const assistantMessage = createMuxMessage("msg-tool-usage-malformed", "assistant", "Hello", {
        historySequence: 1,
        timestamp: 1_700_000_000_000,
      });
      Object.assign((assistantMessage.metadata ??= {}), {
        toolModelUsages: [
          validSameModelToolUsage,
          null,
          42,
          {},
          { model: "m" },
          { model: "m", usage: null },
          validOtherModelToolUsage,
        ],
      });

      await service.rebuildFromMessages(workspaceId, [assistantMessage]);

      const result = await service.getSessionUsage(workspaceId);
      expect(result).toBeDefined();
      expect(result?.lastRequest).toBeUndefined();

      const canonicalSameModel = normalizeToCanonical(sameModel);
      const canonicalOtherModel = normalizeToCanonical(otherModel);
      expect(Object.keys(result?.byModel ?? {}).sort()).toEqual(
        [canonicalOtherModel, canonicalSameModel].sort()
      );

      const expectedSameModelUsage = createDisplayUsage(
        validSameModelToolUsage.usage,
        validSameModelToolUsage.model,
        validSameModelToolUsage.providerMetadata
      );
      const expectedOtherModelUsage = createDisplayUsage(
        validOtherModelToolUsage.usage,
        validOtherModelToolUsage.model,
        validOtherModelToolUsage.providerMetadata
      );
      expect(expectedSameModelUsage).toBeDefined();
      expect(expectedOtherModelUsage).toBeDefined();
      if (!expectedSameModelUsage || !expectedOtherModelUsage || !result) {
        throw new Error("Expected malformed tool usage rebuild test to compute display usage");
      }

      expect(result.byModel[canonicalSameModel]).toEqual(expectedSameModelUsage);
      expect(result.byModel[canonicalOtherModel]).toEqual(expectedOtherModelUsage);
    });

    it("should include historicalUsage from legacy compaction summaries", async () => {
      const workspaceId = "test-workspace";

      // Create a compaction summary with historicalUsage (legacy format)
      const compactionSummary = createMuxMessage("summary-1", "assistant", "Compacted summary", {
        historySequence: 1,
        compacted: true,
        model: "anthropic:claude-sonnet-4-5",
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      });

      // Add historicalUsage - this field was removed from XumMetadata type
      // but may still exist in persisted data from before the change
      (compactionSummary.metadata as Record<string, unknown>).historicalUsage = createUsage(
        5000,
        1000
      );

      // Add a post-compaction message
      const postCompactionMsg = createMuxMessage("msg2", "assistant", "New response", {
        historySequence: 2,
        model: "anthropic:claude-sonnet-4-5",
        usage: { inputTokens: 200, outputTokens: 75, totalTokens: 275 },
      });

      // Seed messages via real historyService
      await historyService.appendToHistory(workspaceId, compactionSummary);
      await historyService.appendToHistory(workspaceId, postCompactionMsg);

      // Delete session-usage.json to trigger rebuild from messages
      const usagePath = path.join(config.sessionsDir, workspaceId, "session-usage.json");
      await fs.rm(usagePath, { force: true });

      const result = await service.getSessionUsage(workspaceId);

      expect(result).toBeDefined();
      // Should include historical usage under "historical" key
      expect(result!.byModel.historical).toBeDefined();
      expect(result!.byModel.historical.input.tokens).toBe(5000);
      expect(result!.byModel.historical.output.tokens).toBe(1000);

      // Should also include current model usage (compaction summary + post-compaction)
      expect(result!.byModel["anthropic:claude-sonnet-4-5"]).toBeDefined();
      expect(result!.byModel["anthropic:claude-sonnet-4-5"].input.tokens).toBe(300); // 100 + 200
    });
  });
});

describe("SessionUsageService on the HistoryService's SessionFiles", () => {
  it("refuses a headless write when the tombstone exists only in its memory volume", async () => {
    const memory = await createTestHistoryService({ files: SessionFilesMemory });
    try {
      const service = new SessionUsageService(memory.config, memory.historyService);
      const workspaceId = "removed-in-memory";
      const tombstonePath = workspaceRemovalTombstonePath(memory.config.rootDir, workspaceId);
      await memory.files.promises.mkdir(path.dirname(tombstonePath), { recursive: true });
      await memory.files.promises.writeFile(
        tombstonePath,
        JSON.stringify({ workspaceId, removedAt: Date.now() })
      );

      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        "anthropic:claude-haiku-4-5",
        { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
        undefined,
        { analyticsSource: "memory_consolidation" }
      );
      expect(recorded).toBeUndefined();
      expect(
        await memory.files.promises.access(path.join(memory.config.sessionsDir, workspaceId)).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await memory.cleanup();
    }
  });

  it("keeps the ledger, the in-flight files and the headless sidecar in its memory volume", async () => {
    // The session-usage files are session files: with memory SessionFiles they live in the
    // memory volume, and the session dir on disk is never created.
    const memory = await createTestHistoryService({ files: SessionFilesMemory });
    try {
      const service = new SessionUsageService(memory.config, memory.historyService);
      const workspaceId = "usage-in-memory";
      const model = "anthropic:claude-sonnet-4-5";
      const sessionDir = path.join(memory.config.sessionsDir, workspaceId);

      await service.recordUsage(workspaceId, model, createUsage(100, 10));
      await service.recordInFlightUsage(workspaceId, "key-a", "msg-a", model, createUsage(20, 2));
      const recorded = await service.recordHeadlessUsage(
        workspaceId,
        "anthropic:claude-haiku-4-5",
        { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
        undefined,
        { analyticsSource: "memory_consolidation" }
      );
      expect(recorded).toBeDefined();

      const names = await memory.files.promises.readdir(sessionDir);
      for (const name of [
        "session-usage.json",
        "session-usage.in-flight",
        HEADLESS_USAGE_FILE_NAME,
      ]) {
        expect(names).toContain(name);
      }
      expect(
        await memory.files.promises.readdir(path.join(sessionDir, "session-usage.in-flight"))
      ).toEqual(["key-a.json"]);

      // A restarted service folds the killed stream's in-flight file into the ledger: the
      // readdir, the read and the delete all go to the memory volume.
      const restarted = new SessionUsageService(memory.config, memory.historyService);
      const result = await restarted.getSessionUsage(workspaceId);
      expect(result?.byModel[model]?.input.tokens).toBe(120);
      expect(result?.byModel["anthropic:claude-haiku-4-5"]?.input.tokens).toBe(40);
      expect(
        await memory.files.promises.readdir(path.join(sessionDir, "session-usage.in-flight"))
      ).toEqual([]);
      expect(
        await fs.access(sessionDir).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await memory.cleanup();
    }
  });
});
