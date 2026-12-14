import { describe, expect, test } from "bun:test";

import { USAGE_WRITE_DRAIN_WINDOW_MS } from "@/constants/streamDrain";

import {
  deriveSideChannelModelCandidates,
  drainPendingUsageWrites,
  trackPendingUsageWrite,
} from "./sideChannel";

describe("deriveSideChannelModelCandidates (provider confinement)", () => {
  test("candidates are the exact configured models, with no same-provider sibling", () => {
    // Routing is per model, not per provider prefix: an injected cheap sibling could route
    // direct to the third party while the workspace model rides a private gateway.
    expect(
      deriveSideChannelModelCandidates({
        aiSettings: { model: "anthropic:claude-opus-5", thinkingLevel: "off" },
      })
    ).toEqual(["anthropic:claude-opus-5"]);
  });

  test("stale legacy aiSettings is excluded once per-agent settings exist", () => {
    // updateAgentAISettings never rewrites legacy aiSettings, so it goes stale the moment a
    // per-agent model is picked and must not become a failover route.
    const candidates = deriveSideChannelModelCandidates({
      agentId: "exec",
      aiSettings: { model: "anthropic:stale-legacy", thinkingLevel: "off" },
      aiSettingsByAgent: {
        plan: { model: "openai:plan-model", thinkingLevel: "off" },
        exec: { model: "ollama:current-exec", thinkingLevel: "off" },
      },
    });
    expect(candidates).toEqual(["ollama:current-exec", "openai:plan-model"]);
  });

  test("per-agent settings without a selected-agent entry still exclude legacy", () => {
    const candidates = deriveSideChannelModelCandidates({
      agentId: "exec",
      aiSettings: { model: "anthropic:stale-legacy", thinkingLevel: "off" },
      aiSettingsByAgent: { plan: { model: "openai:plan-model", thinkingLevel: "off" } },
    });
    expect(candidates).toEqual(["openai:plan-model"]);
  });

  test("no configured model means no candidates", () => {
    expect(deriveSideChannelModelCandidates({})).toEqual([]);
  });
});

describe("drainPendingUsageWrites", () => {
  test("blocks until a tracked usage write settles", async () => {
    // Removal drains before it rolls up usage and deletes the session directory; a write that
    // lands later would be missing from the rollup and recreate the directory.
    const ws = "ws-usage-drain";
    let releaseWrite: () => void = () => undefined;
    let writeSettled = false;
    void trackPendingUsageWrite(
      ws,
      new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }).then(() => {
        writeSettled = true;
      })
    );
    let drained = false;
    const drain = drainPendingUsageWrites(ws).then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(drained).toBe(false);
    releaseWrite();
    await drain;
    expect(writeSettled).toBe(true);
  });

  test("a rejected write still drains", async () => {
    const ws = "ws-rejected-write";
    void trackPendingUsageWrite(ws, Promise.reject(new Error("disk full")));
    await drainPendingUsageWrites(ws);
  });

  test("abandons a wedged usage write after the bounded window", async () => {
    const ws = "ws-wedged-usage-write";
    void trackPendingUsageWrite(ws, new Promise<void>(() => undefined));
    const started = Date.now();
    await drainPendingUsageWrites(ws);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(USAGE_WRITE_DRAIN_WINDOW_MS - 100);
    expect(elapsed).toBeLessThan(USAGE_WRITE_DRAIN_WINDOW_MS + 2_000);
  });
});
