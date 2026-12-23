import { describe, test, expect } from "bun:test";
import { createDisplayUsage, readTurnSteps, recomputeUsageCosts } from "./displayUsage";
import { getTotalCost, sumUsageHistory, type ChatUsageDisplay } from "./usageAggregator";
import { accumulateStepsProviderMetadata, addUsage } from "./usageHelpers";
import { ChatUsageDisplaySchema } from "@/common/orpc/schemas/chatStats";
import type { LanguageModelV2Usage } from "@ai-sdk/provider";

describe("createDisplayUsage", () => {
  describe("AI SDK v6: unified cached token subtraction", () => {
    // AI SDK v6 changed semantics: ALL providers now report inputTokens INCLUSIVE
    // of cached tokens. We always subtract cachedInputTokens + cacheCreateTokens
    // to get the true non-cached input.

    test("subtracts cached tokens for OpenAI model", () => {
      const openAIUsage: LanguageModelV2Usage = {
        inputTokens: 108200, // Includes 71600 cached
        outputTokens: 227,
        totalTokens: 108427,
        cachedInputTokens: 71600,
      };

      const result = createDisplayUsage(openAIUsage, "openai:gpt-5.2");

      expect(result).toBeDefined();
      expect(result!.cached.tokens).toBe(71600);
      // Input = raw minus cached: 108200 - 71600 = 36600
      expect(result!.input.tokens).toBe(36600);
    });

    test("subtracts cached tokens for Anthropic model (v6 semantics)", () => {
      // In v6, Anthropic now reports inputTokens INCLUSIVE of cached tokens
      // (matching OpenAI/Google behavior). inputTokens = input + cache_read + cache_write.
      const anthropicUsage: LanguageModelV2Usage = {
        inputTokens: 108200, // 36600 non-cached + 71600 cache_read
        outputTokens: 227,
        totalTokens: 108427,
        cachedInputTokens: 71600,
      };

      const result = createDisplayUsage(anthropicUsage, "anthropic:claude-opus-4-6");

      expect(result).toBeDefined();
      expect(result!.cached.tokens).toBe(71600);
      // Input = raw minus cached: 108200 - 71600 = 36600 (non-cached only)
      expect(result!.input.tokens).toBe(36600);
    });

    test("subtracts both cached and cache-create for Anthropic with cache creation", () => {
      // Anthropic with both cache_read and cache_creation tokens
      // inputTokens = 500 non-cached + 100000 cache_read + 5000 cache_write = 105500
      const usage: LanguageModelV2Usage = {
        inputTokens: 105500,
        outputTokens: 1000,
        totalTokens: 106500,
        cachedInputTokens: 100000,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-opus-4-6", {
        anthropic: { cacheCreationInputTokens: 5000 },
      });

      expect(result).toBeDefined();
      expect(result!.input.tokens).toBe(500); // 105500 - 100000 - 5000
      expect(result!.cached.tokens).toBe(100000);
      expect(result!.cacheCreate.tokens).toBe(5000);
      expect(result!.output.tokens).toBe(1000);

      // Total should match actual context (no double counting)
      const total =
        result!.input.tokens +
        result!.cached.tokens +
        result!.cacheCreate.tokens +
        result!.output.tokens;
      expect(total).toBe(106500);
    });

    test("subtracts cached tokens for Google model", () => {
      const googleUsage: LanguageModelV2Usage = {
        inputTokens: 74300, // Includes 42600 cached
        outputTokens: 1600,
        totalTokens: 75900,
        cachedInputTokens: 42600,
      };

      const result = createDisplayUsage(googleUsage, "google:gemini-3-pro-preview");

      expect(result).toBeDefined();
      expect(result!.cached.tokens).toBe(42600);
      // Input = raw minus cached: 74300 - 42600 = 31700
      expect(result!.input.tokens).toBe(31700);
    });
  });

  describe("backward compatibility with pre-v6 data", () => {
    test("clamps to 0 when pre-v6 Anthropic data has inputTokens excluding cache", () => {
      // Pre-v6 historical data: inputTokens excluded cache, so subtracting
      // would go negative. Math.max(0, ...) ensures no negative values.
      const oldFormatUsage: LanguageModelV2Usage = {
        inputTokens: 500, // Pre-v6: non-cached only
        outputTokens: 227,
        totalTokens: 72327,
        cachedInputTokens: 71600,
      };

      const result = createDisplayUsage(oldFormatUsage, "anthropic:claude-sonnet-4-5");

      expect(result).toBeDefined();
      // Input clamps to 0 (500 - 71600 would be negative)
      expect(result!.input.tokens).toBe(0);
      expect(result!.cached.tokens).toBe(71600);
      // Total is approximately correct (off by 500 non-cached, acceptable for old data)
    });

    test("uses outputTokens directly when smaller than reasoningTokens (reasoning-exclusive rows)", () => {
      // Some historical Gemini rows persisted outputTokens exclusive of
      // reasoning (candidatesTokenCount), so output < reasoning. The display must
      // show the text tokens, not clamp to 0.
      const usage: LanguageModelV2Usage = {
        inputTokens: 9416,
        outputTokens: 1,
        totalTokens: 9417,
        reasoningTokens: 37,
      };

      const result = createDisplayUsage(usage, "google:gemini-3.6-flash");

      expect(result).toBeDefined();
      expect(result!.output.tokens).toBe(1);
      expect(result!.reasoning.tokens).toBe(37);
    });

    test("still subtracts reasoning from inclusive outputTokens", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        reasoningTokens: 200,
      };

      const result = createDisplayUsage(usage, "openai:gpt-5.2");

      expect(result).toBeDefined();
      expect(result!.output.tokens).toBe(300);
      expect(result!.reasoning.tokens).toBe(200);
    });
  });

  test("returns undefined for undefined usage", () => {
    expect(createDisplayUsage(undefined, "openai:gpt-5.2")).toBeUndefined();
  });

  test("handles zero cached tokens", () => {
    const usage: LanguageModelV2Usage = {
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      cachedInputTokens: 0,
    };

    const result = createDisplayUsage(usage, "openai:gpt-5.2");

    expect(result).toBeDefined();
    expect(result!.input.tokens).toBe(1000);
    expect(result!.cached.tokens).toBe(0);
  });

  test("handles missing cachedInputTokens field", () => {
    const usage: LanguageModelV2Usage = {
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
    };

    const result = createDisplayUsage(usage, "openai:gpt-5.2");

    expect(result).toBeDefined();
    expect(result!.input.tokens).toBe(1000);
    expect(result!.cached.tokens).toBe(0);
  });

  test("separates GPT-5.6 input, cache reads, and cache writes with 0.1x read / 1.25x write rates", () => {
    // OpenAI explicit-caching accounting: inputTokens is inclusive of cache
    // reads and writes; writes arrive through the legacy provider-neutral
    // `anthropic.cacheCreationInputTokens` metadata key (withCacheWriteMetadata
    // re-injects it from AI SDK 7 usage.inputTokenDetails.cacheWriteTokens).
    const usage: LanguageModelV2Usage = {
      inputTokens: 105500, // 500 uncached + 100000 cache-read + 5000 cache-write
      outputTokens: 1000,
      totalTokens: 106500,
      cachedInputTokens: 100000,
    };

    const result = createDisplayUsage(usage, "openai:gpt-5.6-luna", {
      anthropic: { cacheCreationInputTokens: 5000 },
    });

    expect(result).toBeDefined();
    expect(result!.input.tokens).toBe(500);
    expect(result!.cached.tokens).toBe(100000);
    expect(result!.cacheCreate.tokens).toBe(5000);
    // Luna base rates: $0.20/M input, $0.02/M cache read (0.1x), $0.25/M cache
    // write (1.25x), $1.20/M output. These land near 1e-3, so the default
    // toBeCloseTo precision of 2 would accept any of them; pin it explicitly.
    expect(result!.input.cost_usd).toBeCloseTo(0.0001, 10);
    expect(result!.cached.cost_usd).toBeCloseTo(0.002, 10);
    expect(result!.cacheCreate.cost_usd).toBeCloseTo(0.00125, 10);
    expect(result!.output.cost_usd).toBeCloseTo(0.0012, 10);
  });

  test("reconciles Grok usage to xAI's exact billed cost", () => {
    const usage: LanguageModelV2Usage = {
      inputTokens: 1000,
      outputTokens: 500,
      reasoningTokens: 100,
      totalTokens: 1500,
    };

    const result = createDisplayUsage(usage, "xai:grok-4.5", {
      xai: { costInUsdTicks: 50_000_000 }, // $0.005 exact billed cost
    });

    expect(result).toBeDefined();
    const totalCost =
      result!.input.cost_usd! +
      result!.cached.cost_usd! +
      result!.cacheCreate.cost_usd! +
      result!.output.cost_usd! +
      result!.reasoning.cost_usd!;
    expect(totalCost).toBeCloseTo(0.005, 12);
  });

  describe("tiered long-context pricing", () => {
    // Standard $/1M input, cached input and output as published on each model page, e.g.
    // https://developers.openai.com/api/docs/models/gpt-6.2-astra (retrieved 2026-11-17):
    // 30-minute cache writes at 1.25x input; above 272K input, input and cache rates
    // double and output costs 1.5x for the full request.
    test.each([
      ["openai:gpt-6.2-sol", 2, 0.1, 10],
      ["openai:gpt-6.2-astra", 8, 0.4, 40],
      ["openai:gpt-6.3-astra", 8, 0.4, 40],
      ["openai:gpt-6.1-sol", 2, 0.1, 10],
      ["openai:gpt-6-luna", 0.1, 0.01, 0.5],
    ] as const)(
      "applies %s pricing only above the 272K boundary",
      (model, input, cached, output) => {
        for (const tokens of [272000, 272001]) {
          const longContext = tokens > 272000;
          // inputTokens is inclusive of cache reads and writes; the tier is chosen from
          // the whole prompt, so the boundary also moves cache-read and cache-write rates.
          const result = createDisplayUsage(
            {
              inputTokens: tokens,
              cachedInputTokens: 100000,
              outputTokens: 1000,
              totalTokens: tokens + 1000,
            },
            model,
            { anthropic: { cacheCreationInputTokens: 5000 } }
          );
          expect(result?.input.cost_usd).toBeCloseTo(
            (((tokens - 105000) * input) / 1e6) * (longContext ? 2 : 1),
            12
          );
          expect(result?.cached.cost_usd).toBeCloseTo(0.1 * cached * (longContext ? 2 : 1), 12);
          // Cache writes bill at 1.25x the active input rate.
          expect(result?.cacheCreate.cost_usd).toBeCloseTo(
            0.005 * input * 1.25 * (longContext ? 2 : 1),
            12
          );
          expect(result?.output.cost_usd).toBeCloseTo(0.001 * output * (longContext ? 1.5 : 1), 12);
        }
      }
    );

    test("applies Haiku 5.5's 5x tier only above its published 100K boundary", () => {
      for (const tokens of [100000, 100001]) {
        const multiplier = tokens > 100000 ? 5 : 1;
        const result = createDisplayUsage(
          { inputTokens: tokens, outputTokens: 1000, totalTokens: tokens + 1000 },
          "anthropic:claude-haiku-5-5"
        );
        expect(result?.input.cost_usd).toBeCloseTo(((tokens * 0.1) / 1e6) * multiplier, 12);
        expect(result?.output.cost_usd).toBeCloseTo(0.001 * 0.5 * multiplier, 12);
      }
    });

    test("applies GPT-5.5's long-context tier only above its published 272K boundary", () => {
      for (const tokens of [272000, 272001]) {
        const longContext = tokens > 272000;
        const result = createDisplayUsage(
          { inputTokens: tokens, outputTokens: 1000, totalTokens: tokens + 1000 },
          "openai:gpt-5.5"
        );
        expect(result?.input.cost_usd).toBeCloseTo(
          ((tokens * 5) / 1e6) * (longContext ? 2 : 1),
          12
        );
        expect(result?.output.cost_usd).toBeCloseTo(0.001 * 30 * (longContext ? 1.5 : 1), 12);
      }
    });

    test("prices Gemini 3.1 Pro above its 200K threshold at the long-context rates", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 250000,
        outputTokens: 1000,
        totalTokens: 251000,
      };

      const result = createDisplayUsage(usage, "google:gemini-3.1-pro-preview");

      expect(result).toBeDefined();
      expect(result!.input.cost_usd).toBeCloseTo(1);
      expect(result!.output.cost_usd).toBeCloseTo(0.018);
    });

    test("keeps Claude Sonnet 4.6 on standard pricing across the native 1M context window", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 250000,
        outputTokens: 1000,
        totalTokens: 251000,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-sonnet-4-6");

      expect(result).toBeDefined();
      expect(result!.input.cost_usd).toBeCloseTo(0.75);
      expect(result!.output.cost_usd).toBeCloseTo(0.015);
    });

    test("switches Claude Sonnet 4.5 to premium long-context pricing above 200K", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 250000,
        outputTokens: 1000,
        totalTokens: 251000,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-sonnet-4-5");

      expect(result).toBeDefined();
      expect(result!.input.cost_usd).toBeCloseTo(1.5);
      expect(result!.output.cost_usd).toBeCloseTo(0.0225);
    });

    test("keeps the recorded costs of a tiered aggregate without an unknown-pricing flag", () => {
      const model = "anthropic:claude-haiku-5-5";
      // Each request is under Haiku 5.5's 100K threshold; their sum is not. Rows recorded
      // before per-request long-context shares carry none.
      const request = () => {
        const { longContextTokens: _share, ...usage } = createDisplayUsage(
          { inputTokens: 80000, outputTokens: 500, totalTokens: 80500 },
          model
        )!;
        return usage;
      };
      const aggregate = sumUsageHistory([request(), request()])!;

      const result = recomputeUsageCosts(aggregate, model, { aggregatedUsage: true });

      expect(result).toEqual(aggregate);
      expect(result.hasUnknownCosts).toBeUndefined();
    });

    test("recomputes persisted GPT-6 Astra usage with the higher long-context tier", () => {
      const result = recomputeUsageCosts(
        {
          input: { tokens: 280000 },
          cached: { tokens: 0 },
          cacheCreate: { tokens: 0 },
          output: { tokens: 1000 },
          reasoning: { tokens: 500 },
          model: "openai:gpt-6-astra",
        },
        "openai:gpt-6-astra"
      );

      expect(result.input.cost_usd).toBeCloseTo(5.6);
      expect(result.output.cost_usd).toBeCloseTo(0.075);
      expect(result.reasoning.cost_usd).toBeCloseTo(0.0375);
    });
  });

  describe("Legacy subscription-covered usage costs", () => {
    test("returns $0 costs when providerMetadata.mux.costsIncluded is true", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1000, // OpenAI includes cached tokens
        outputTokens: 500,
        totalTokens: 1500,
        cachedInputTokens: 200,
      };

      const result = createDisplayUsage(usage, "openai:gpt-5.2", {
        mux: { costsIncluded: true },
      });

      expect(result).toBeDefined();
      // Token handling remains unchanged
      expect(result!.input.tokens).toBe(800);
      expect(result!.cached.tokens).toBe(200);

      expect(result!.input.cost_usd).toBe(0);
      expect(result!.cached.cost_usd).toBe(0);
      expect(result!.cacheCreate.cost_usd).toBe(0);
      expect(result!.output.cost_usd).toBe(0);
      expect(result!.reasoning.cost_usd).toBe(0);
    });

    test("preserves zero costs for historical Codex usage marked as included", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1500, // includes cached input tokens
        outputTokens: 450,
        reasoningTokens: 150,
        totalTokens: 1950,
        cachedInputTokens: 500,
      };

      const result = createDisplayUsage(usage, "openai:gpt-5.3-codex", {
        mux: { costsIncluded: true },
      });

      expect(result).toBeDefined();
      // Token accounting still happens for display/analytics.
      expect(result!.input.tokens).toBe(1000);
      expect(result!.cached.tokens).toBe(500);
      expect(result!.output.tokens).toBe(300);
      expect(result!.reasoning.tokens).toBe(150);

      expect(result!.input.cost_usd).toBe(0);
      expect(result!.cached.cost_usd).toBe(0);
      expect(result!.cacheCreate.cost_usd).toBe(0);
      expect(result!.output.cost_usd).toBe(0);
      expect(result!.reasoning.cost_usd).toBe(0);
    });

    test("gpt-5.3-codex routed through API key never gets force-reset to $0", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1500, // includes cached input tokens
        outputTokens: 450,
        reasoningTokens: 150,
        totalTokens: 1950,
        cachedInputTokens: 500,
      };

      const result = createDisplayUsage(usage, "openai:gpt-5.3-codex", {
        mux: { costsIncluded: false },
      });

      expect(result).toBeDefined();
      expect(result!.costsIncluded).toBeUndefined();

      expect(result!.input.cost_usd).toBeGreaterThan(0);
      expect(result!.cached.cost_usd).toBeGreaterThan(0);
      expect(result!.output.cost_usd).toBeGreaterThan(0);
      expect(result!.reasoning.cost_usd).toBeGreaterThan(0);
    });

    test("returns $0 costs even when model pricing is unknown", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      };

      const result = createDisplayUsage(usage, "openai:some-unknown-model", {
        mux: { costsIncluded: true },
      });

      expect(result).toBeDefined();
      expect(result!.input.cost_usd).toBe(0);
      expect(result!.cached.cost_usd).toBe(0);
      expect(result!.cacheCreate.cost_usd).toBe(0);
      expect(result!.output.cost_usd).toBe(0);
      expect(result!.reasoning.cost_usd).toBe(0);
    });
  });
  describe("Anthropic cache creation tokens from providerMetadata", () => {
    // Cache creation tokens are Anthropic-specific and only available in
    // providerMetadata.anthropic.cacheCreationInputTokens, not in LanguageModelV2Usage.
    // This is critical for liveUsage display during streaming.

    test("extracts cacheCreationInputTokens from providerMetadata", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-sonnet-4-20250514", {
        anthropic: { cacheCreationInputTokens: 800 },
      });

      expect(result).toBeDefined();
      expect(result!.cacheCreate.tokens).toBe(800);
    });

    test("cacheCreate is 0 when providerMetadata is undefined", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-sonnet-4-20250514");

      expect(result).toBeDefined();
      expect(result!.cacheCreate.tokens).toBe(0);
    });

    test("cacheCreate is 0 when anthropic metadata lacks cacheCreationInputTokens", () => {
      const usage: LanguageModelV2Usage = {
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
      };

      const result = createDisplayUsage(usage, "anthropic:claude-sonnet-4-20250514", {
        anthropic: { someOtherField: 123 },
      });

      expect(result).toBeDefined();
      expect(result!.cacheCreate.tokens).toBe(0);
    });
  });
});

describe("long-context tiers chosen per request", () => {
  // Haiku 5.5 bills a whole request at 5x once its prompt passes 100K tokens.
  const MODEL = "anthropic:claude-haiku-5-5";
  interface Step {
    usage: LanguageModelV2Usage;
    providerMetadata?: Record<string, unknown>;
  }
  const step = (usage: Partial<LanguageModelV2Usage>, cacheWrite1h = 0): Step => ({
    usage: { inputTokens: 0, outputTokens: 500, totalTokens: 0, ...usage },
    ...(cacheWrite1h > 0 && {
      providerMetadata: {
        anthropic: {
          cacheCreationInputTokens: cacheWrite1h,
          usage: {
            cache_creation: {
              ephemeral_5m_input_tokens: 0,
              ephemeral_1h_input_tokens: cacheWrite1h,
            },
          },
        },
      },
    }),
  });
  const turnUsage = (steps: Step[]): LanguageModelV2Usage =>
    steps.reduce<LanguageModelV2Usage | undefined>((sum, s) => addUsage(sum, s.usage), undefined)!;
  /** A turn as the stream end records it: summed usage plus the steps' summed metadata. */
  const priceTurn = (steps: Step[]): ChatUsageDisplay =>
    createDisplayUsage(turnUsage(steps), MODEL, accumulateStepsProviderMetadata(steps, MODEL))!;
  /** What the provider bills: each step priced as its own request. */
  const priceRequests = (steps: Step[]): ChatUsageDisplay =>
    sumUsageHistory(steps.map((s) => createDisplayUsage(s.usage, MODEL, s.providerMetadata)!))!;
  const totalCost = (usage: ChatUsageDisplay) => getTotalCost(usage) ?? NaN;

  test("steps each under the threshold price at base rates although their sum is over", () => {
    const steps = [step({ inputTokens: 80_000 }), step({ inputTokens: 90_000 })];
    const summedPrompt = createDisplayUsage(turnUsage(steps), MODEL)!;
    expect(summedPrompt.input.tokens).toBeGreaterThan(100_000);

    const turn = priceTurn(steps);

    expect(totalCost(turn)).toBeCloseTo(totalCost(priceRequests(steps)), 12);
    expect(totalCost(turn) * 4).toBeLessThan(totalCost(summedPrompt));
  });

  test("one step over the threshold prices only that step at the long-context rate", () => {
    const steps = [
      step({ inputTokens: 60_000 }),
      step(
        {
          inputTokens: 130_000,
          cachedInputTokens: 100_000,
          outputTokens: 800,
          reasoningTokens: 300,
        },
        20_000
      ),
      step({ inputTokens: 70_000, cachedInputTokens: 50_000 }),
    ];
    const turn = priceTurn(steps);
    const requests = priceRequests(steps);
    const cost = (usage: ChatUsageDisplay, key: "input" | "cached" | "cacheCreate") =>
      usage[key].cost_usd ?? NaN;
    const outputCost = (usage: ChatUsageDisplay) =>
      (usage.output.cost_usd ?? NaN) + (usage.reasoning.cost_usd ?? NaN);

    for (const key of ["input", "cached", "cacheCreate"] as const) {
      expect(cost(turn, key)).toBeCloseTo(cost(requests, key), 12);
    }
    expect(outputCost(turn)).toBeCloseTo(outputCost(requests), 12);
    expect(totalCost(turn)).toBeCloseTo(totalCost(requests), 12);
    // Without per-step shares the summed prompt would bill the whole turn at the long rate.
    const summedPrompt = createDisplayUsage(
      turnUsage(steps),
      MODEL,
      accumulateStepsProviderMetadata(steps, undefined)
    )!;
    expect(totalCost(turn)).toBeLessThan(totalCost(summedPrompt));
  });

  test("a recorded share keeps its costs when repriced under a model with another threshold", () => {
    // Classified long under Haiku 5.5's 100K threshold; GPT-6 Sol's is 272K. Neither a session
    // aggregate nor its last request records which threshold its share was classified at.
    const recorded = priceTurn([step({ inputTokens: 150_000 })]);

    for (const aggregatedUsage of [false, true]) {
      const repriced = recomputeUsageCosts(recorded, "openai:gpt-6-sol", { aggregatedUsage });

      expect(totalCost(repriced)).toBeCloseTo(totalCost(recorded), 12);
    }
  });

  test("an aggregate keeps its recorded costs once one summed entry lacks a share", () => {
    const { longContextTokens: _share, ...legacy } = priceTurn([
      step({ inputTokens: 60_000 }),
      step({ inputTokens: 130_000 }),
    ]);
    const aggregate = sumUsageHistory([priceTurn([step({ inputTokens: 90_000 })]), legacy])!;

    expect(aggregate.longContextTokens).toBeUndefined();
    expect(recomputeUsageCosts(aggregate, MODEL, { aggregatedUsage: true })).toEqual(aggregate);
  });

  test("an aggregate of exact xAI costs keeps them when repriced", () => {
    const xaiModel = "xai:grok-4.7";
    const steps = [
      { usage: { inputTokens: 150_000, outputTokens: 1_000, totalTokens: 0 }, ticks: 7e9 },
      { usage: { inputTokens: 250_000, outputTokens: 1_000, totalTokens: 0 }, ticks: 13e9 },
    ].map((s) => ({ usage: s.usage, providerMetadata: { xai: { costInUsdTicks: s.ticks } } }));
    const turn = createDisplayUsage(
      turnUsage(steps),
      xaiModel,
      accumulateStepsProviderMetadata(steps, xaiModel)
    )!;
    expect(totalCost(turn)).toBeCloseTo(2, 12);

    const repriced = recomputeUsageCosts(sumUsageHistory([turn])!, xaiModel, {
      aggregatedUsage: true,
    });

    expect(totalCost(repriced)).toBeCloseTo(2, 12);
  });

  describe("turns recorded without per-request shares", () => {
    /** A legacy row: the summed usage plus the last step and step count, no shares. */
    const legacyTurn = (prompts: number[]) => {
      const steps = prompts.map((inputTokens) => step({ inputTokens }));
      const lastStep = steps[steps.length - 1];
      return {
        steps,
        price: () =>
          createDisplayUsage(turnUsage(steps), MODEL, undefined, undefined, {
            lastStepUsage: lastStep.usage,
            stepCount: steps.length,
          })!,
      };
    };

    test("a last step at or under the threshold prices the whole turn at base rates", () => {
      const turn = legacyTurn([60_000, 80_000, 100_000]);
      expect(totalCost(turn.price())).toBeCloseTo(totalCost(priceRequests(turn.steps)), 12);
    });

    test("a request that crosses the threshold prices whole at the long rate", () => {
      // Two steps fix both prompts exactly: 50K, then 101K over the 100K threshold.
      const steps = [50_000, 101_000].map((inputTokens) => step({ inputTokens, outputTokens: 0 }));
      const priced = createDisplayUsage(turnUsage(steps), MODEL, undefined, undefined, {
        lastStepUsage: steps[1].usage,
        stepCount: 2,
      })!;

      expect(totalCost(priced)).toBeCloseTo(totalCost(priceRequests(steps)), 12);
    });

    test("a final step that emitted no part still counts as a step", () => {
      // StreamManager persists no start for a step without parts, so the list is [0].
      const steps = [
        step({ inputTokens: 50_000 }),
        step({ inputTokens: 101_000, outputTokens: 0 }),
      ];
      const priced = createDisplayUsage(
        turnUsage(steps),
        MODEL,
        undefined,
        undefined,
        readTurnSteps({ contextUsage: steps[1].usage, stepStartPartIndices: [0] })
      )!;

      expect(totalCost(priced)).toBeCloseTo(totalCost(priceRequests(steps)), 12);
    });

    test("the last step prices at its own recorded counts", () => {
      // Only the 101K request's 1K output is long, not the prompt ratio of all 11K.
      const steps = [
        step({ inputTokens: 50_000, outputTokens: 10_000 }),
        step({ inputTokens: 101_000, outputTokens: 1_000 }),
      ];
      const priced = createDisplayUsage(turnUsage(steps), MODEL, undefined, undefined, {
        lastStepUsage: steps[1].usage,
        stepCount: 2,
      })!;

      expect(totalCost(priced)).toBeCloseTo(totalCost(priceRequests(steps)), 12);
    });

    test("a mid-turn compaction prices the earlier steps long and the last step base", () => {
      // The earlier steps average over the threshold, so at least one of them crossed it.
      const turn = legacyTurn([120_000, 150_000, 30_000]);
      expect(totalCost(turn.price())).toBeCloseTo(totalCost(priceRequests(turn.steps)), 12);
    });

    test("a last step over the threshold prices the steps past it long", () => {
      // Prompts grow evenly; the last five of ten steps are over the threshold.
      const turn = legacyTurn([20, 40, 60, 80, 100, 120, 140, 160, 180, 200].map((k) => k * 1_000));
      const estimate = totalCost(turn.price());
      expect(estimate / totalCost(priceRequests(turn.steps))).toBeCloseTo(1, 1);
      expect(estimate).toBeLessThan(totalCost(createDisplayUsage(turnUsage(turn.steps), MODEL)!));
    });

    test("a last step without a valid prompt count prices the turn as one request", () => {
      const usage = turnUsage([step({ inputTokens: 130_000 })]);
      const oneRequest = createDisplayUsage(usage, MODEL)!;

      for (const contextUsage of [{}, { inputTokens: -1 }]) {
        const priced = createDisplayUsage(
          usage,
          MODEL,
          undefined,
          undefined,
          readTurnSteps({ contextUsage })
        )!;

        expect(totalCost(priced)).toBeCloseTo(totalCost(oneRequest), 12);
      }
    });

    test("a last step with a malformed count prices the turn as one request", () => {
      // The earlier steps average over the threshold, so a valid last step would take the
      // mid-turn-compaction branch.
      const usage = turnUsage([step({ inputTokens: 400_000 })]);
      const oneRequest = createDisplayUsage(usage, MODEL)!;

      for (const contextUsage of [
        { inputTokens: 50_000, outputTokens: "bad" },
        { inputTokens: 50_000, cachedInputTokens: -10 },
      ]) {
        const priced = createDisplayUsage(
          usage,
          MODEL,
          undefined,
          undefined,
          readTurnSteps({ contextUsage, stepStartPartIndices: [0, 1, 2] })
        )!;

        expect(totalCost(priced)).toBeCloseTo(totalCost(oneRequest), 12);
      }
    });

    test("a compaction summary prices its compaction request as one request", () => {
      // The summary row keeps the request's usage but records the post-compaction context
      // estimate as contextUsage, which is no step of that request.
      const request = step({ inputTokens: 150_000 });
      const priced = createDisplayUsage(
        turnUsage([request]),
        MODEL,
        undefined,
        undefined,
        readTurnSteps({ compacted: "user", contextUsage: step({ inputTokens: 12_000 }).usage })
      )!;

      expect(totalCost(priced)).toBeCloseTo(totalCost(priceRequests([request])), 12);
    });

    test("a last step with a larger prompt than the whole turn prices the turn as one request", () => {
      const request = step({ inputTokens: 80_000 });
      const priced = createDisplayUsage(
        turnUsage([request]),
        MODEL,
        undefined,
        undefined,
        readTurnSteps({ contextUsage: step({ inputTokens: 150_000 }).usage })
      )!;

      expect(totalCost(priced)).toBeCloseTo(totalCost(priceRequests([request])), 12);
    });

    test("counts steps only from a trusted step list", () => {
      const priceWithList = (steps: Step[], stepStartPartIndices: unknown) =>
        createDisplayUsage(
          turnUsage(steps),
          MODEL,
          undefined,
          undefined,
          readTurnSteps({ contextUsage: steps[steps.length - 1].usage, stepStartPartIndices })
        )!;
      const compaction = [120_000, 150_000, 30_000].map((inputTokens) => step({ inputTokens }));
      expect(totalCost(priceWithList(compaction, [0, 2, 5]))).toBeCloseTo(
        totalCost(priceRequests(compaction)),
        12
      );

      // A corrupted list must not split a one-request turn into steps.
      const oneRequest = [step({ inputTokens: 130_000 })];
      for (const stepStartPartIndices of [
        ["bad", "bad", "bad"],
        [1, 2, 3],
        [0, 0, 0],
      ]) {
        expect(totalCost(priceWithList(oneRequest, stepStartPartIndices))).toBeCloseTo(
          totalCost(priceRequests(oneRequest)),
          12
        );
      }
    });

    test("a recorded per-request share wins over the last-step estimate", () => {
      const steps = [step({ inputTokens: 80_000 }), step({ inputTokens: 130_000 })];
      const usage = createDisplayUsage(
        turnUsage(steps),
        MODEL,
        accumulateStepsProviderMetadata(steps, MODEL),
        undefined,
        { lastStepUsage: steps[1].usage, stepCount: 2 }
      )!;
      expect(totalCost(usage)).toBeCloseTo(totalCost(priceRequests(steps)), 12);
    });
  });

  test("a malformed persisted share prices no more than every token at the long rate", () => {
    const allLong = priceTurn([step({ inputTokens: 130_000, cachedInputTokens: 30_000 })]);
    const huge = 1e12;
    const corrupt: ChatUsageDisplay = {
      ...allLong,
      longContextTokens: {
        input: huge,
        cached: huge,
        cacheCreate: huge,
        cacheCreate1h: huge,
        output: huge,
      },
    };

    const repaired = recomputeUsageCosts(corrupt, MODEL);

    expect(totalCost(repaired)).toBeCloseTo(totalCost(allLong), 12);
    expect(repaired.longContextTokens).toEqual(allLong.longContextTokens);
  });
});

describe("Anthropic 1h-TTL cache-write pricing", () => {
  const CACHE_WRITE = 40_000;
  // Raw Anthropic usage as the SDK surfaces it on providerMetadata.anthropic.usage.
  const metadata = (split?: { fiveMinute: number; oneHour: number }) => ({
    anthropic: {
      cacheCreationInputTokens: CACHE_WRITE,
      ...(split && {
        usage: {
          cache_creation: {
            ephemeral_5m_input_tokens: split.fiveMinute,
            ephemeral_1h_input_tokens: split.oneHour,
          },
        },
      }),
    },
  });
  const display = (
    model: string,
    meta: Record<string, unknown> | undefined,
    inputTokens = CACHE_WRITE + 10_000
  ) => {
    const usage = createDisplayUsage({ inputTokens, outputTokens: 500 }, model, meta);
    if (usage === undefined) throw new Error("expected display usage");
    return usage;
  };
  const cacheWriteCost = (usage: ReturnType<typeof display>) => {
    const cost = usage.cacheCreate.cost_usd;
    if (cost === undefined) throw new Error("expected a priced cache write");
    return cost;
  };

  test("prices a 1h write at 2x the response's own input rate, above the 5m rate", () => {
    // Haiku 5.5 crosses its 100K tier, so the 1h rate must follow the tier's input rate.
    for (const [model, inputTokens] of [
      ["anthropic:claude-sonnet-5-5", undefined],
      ["anthropic:claude-opus-4-8", undefined],
      ["anthropic:claude-haiku-5-5", 150_000],
    ] as const) {
      const fiveMinute = display(model, metadata(), inputTokens);
      const oneHour = display(
        model,
        metadata({ fiveMinute: 0, oneHour: CACHE_WRITE }),
        inputTokens
      );
      const inputRate = (oneHour.input.cost_usd ?? NaN) / oneHour.input.tokens;
      expect(oneHour.cacheCreate1hTokens).toBe(CACHE_WRITE);
      expect(cacheWriteCost(oneHour) / CACHE_WRITE).toBeCloseTo(2 * inputRate, 15);
      expect(cacheWriteCost(oneHour)).toBeGreaterThan(cacheWriteCost(fiveMinute));
      expect(getTotalCost(oneHour)).toBeGreaterThan(getTotalCost(fiveMinute) ?? Infinity);
    }
  });

  test("keeps the 5m price when no 1h split is reported", () => {
    const model = "anthropic:claude-sonnet-5-5";
    const noSplit = display(model, metadata());
    const allFiveMinute = display(model, metadata({ fiveMinute: CACHE_WRITE, oneHour: 0 }));
    expect(noSplit.cacheCreate1hTokens).toBeUndefined();
    expect(allFiveMinute.cacheCreate1hTokens).toBeUndefined();
    expect(cacheWriteCost(allFiveMinute)).toBe(cacheWriteCost(noSplit));
    // A malformed persisted split self-heals to the 5m price instead of a negative count.
    const malformed = display(model, {
      anthropic: {
        cacheCreationInputTokens: CACHE_WRITE,
        usage: { cache_creation: { ephemeral_1h_input_tokens: -5 } },
      },
    });
    expect(cacheWriteCost(malformed)).toBe(cacheWriteCost(noSplit));
  });

  test("prices each part of a mixed 5m/1h split at its own rate", () => {
    const model = "anthropic:claude-sonnet-5-5";
    const fiveMinuteRate = cacheWriteCost(display(model, metadata())) / CACHE_WRITE;
    const oneHourRate =
      cacheWriteCost(display(model, metadata({ fiveMinute: 0, oneHour: CACHE_WRITE }))) /
      CACHE_WRITE;
    const mixed = display(model, metadata({ fiveMinute: 30_000, oneHour: 10_000 }));
    expect(mixed.cacheCreate1hTokens).toBe(10_000);
    expect(cacheWriteCost(mixed)).toBeCloseTo(30_000 * fiveMinuteRate + 10_000 * oneHourRate, 12);
  });

  test("repricing and session aggregates keep the 1h premium", () => {
    const model = "anthropic:claude-sonnet-5-5";
    const mixed = display(model, metadata({ fiveMinute: 30_000, oneHour: 10_000 }));
    const parsed = ChatUsageDisplaySchema.parse(mixed);
    expect(getTotalCost(recomputeUsageCosts(parsed, model))).toBeCloseTo(
      getTotalCost(mixed) ?? NaN,
      12
    );

    const aggregate = sumUsageHistory([mixed, display(model, metadata())]);
    if (aggregate === undefined) throw new Error("expected an aggregate");
    expect(aggregate.cacheCreate1hTokens).toBe(10_000);
    const repriced = recomputeUsageCosts(aggregate, model, { aggregatedUsage: true });
    expect(getTotalCost(repriced)).toBeCloseTo(getTotalCost(aggregate) ?? NaN, 12);
  });

  test("repricing repairs a malformed 1h share instead of carrying it into later sums", () => {
    const model = "anthropic:claude-sonnet-5-5";
    const write = (tokens: number, oneHour: number) =>
      display(model, {
        anthropic: {
          cacheCreationInputTokens: tokens,
          usage: {
            cache_creation: {
              ephemeral_5m_input_tokens: tokens - oneHour,
              ephemeral_1h_input_tokens: oneHour,
            },
          },
        },
      });
    // A persisted row claims 100 1h tokens out of only 10 cache-write tokens.
    const corrupt = { ...write(10, 10), cacheCreate1hTokens: 100 };
    const repaired = recomputeUsageCosts(corrupt, model);
    const later = sumUsageHistory([repaired, write(90, 0)]);
    const expected = sumUsageHistory([write(10, 10), write(90, 0)]);
    if (later === undefined || expected === undefined) throw new Error("expected aggregates");
    expect(recomputeUsageCosts(later, model).cacheCreate.cost_usd).toBeCloseTo(
      expected.cacheCreate.cost_usd ?? NaN,
      12
    );
  });
});

describe("OpenAI service-tier pricing (#4352)", () => {
  const tierMetadata = (tier: string | undefined) =>
    tier === undefined ? undefined : { openai: { serviceTier: tier } };
  const display = (model: string, inputTokens: number, tier?: string, outputTokens = 1_000) => {
    const usage = createDisplayUsage({ inputTokens, outputTokens }, model, tierMetadata(tier));
    if (usage === undefined) throw new Error("expected display usage");
    return usage;
  };
  const cost = (model: string, inputTokens: number, tier?: string) => {
    const total = getTotalCost(display(model, inputTokens, tier));
    if (total === undefined) throw new Error("expected a priced model");
    return total;
  };

  test("prices the tier the provider reported, not the base rate", () => {
    const sol = (tier?: string) => cost("openai:gpt-6.1-sol", 100_000, tier);
    // A ramp-downgraded Fast request reports "default" and is billed at Standard.
    expect(sol("default")).toBe(sol(undefined));
    expect(sol("auto")).toBe(sol(undefined));
    expect(sol("priority")).toBe(sol("fast"));
    expect(sol("fast")).toBeGreaterThan(sol("default"));
    expect(sol("flex")).toBeLessThan(sol("default"));
  });

  test("scales long-context Fast from the Standard long rate across the 272K boundary", () => {
    const ratio = (inputTokens: number) =>
      cost("openai:gpt-6.1-sol", inputTokens, "fast") / cost("openai:gpt-6.1-sol", inputTokens);
    expect(ratio(272_000)).toBeGreaterThan(1);
    expect(ratio(272_001)).toBeCloseTo(ratio(272_000), 12);
  });

  test("charges the highest published rate for an unpublished Fast long-context cell", () => {
    // gpt-5.5 publishes Fast short-context rates only.
    const fastShort = display("openai:gpt-5.5", 272_000, "priority");
    const standardLong = display("openai:gpt-5.5", 272_001);
    const fastLong = display("openai:gpt-5.5", 272_001, "priority");
    const perToken = (value: number | undefined, tokens: number) => (value ?? NaN) / tokens;
    expect(getTotalCost(fastLong)).toBeGreaterThan(getTotalCost(standardLong) ?? Infinity);
    expect(fastLong.input.cost_usd).toBeCloseTo(
      272_001 *
        Math.max(
          perToken(fastShort.input.cost_usd, 272_000),
          perToken(standardLong.input.cost_usd, 272_001)
        ),
      12
    );
    expect(fastLong.output.cost_usd).toBeCloseTo(
      Math.max(fastShort.output.cost_usd ?? NaN, standardLong.output.cost_usd ?? NaN),
      12
    );
  });

  test("prices an unknown reported tier at least as high as Fast", () => {
    const unknown = cost("openai:gpt-6.1-sol", 100_000, "hyperfast");
    expect(unknown).toBeGreaterThan(cost("openai:gpt-6.1-sol", 100_000));
    expect(unknown).toBeGreaterThanOrEqual(cost("openai:gpt-6.1-sol", 100_000, "fast"));
    // A published Ultrafast card is part of the highest-published-rate fallback.
    expect(cost("openai:gpt-6-astra", 100_000, "hyperfast")).toBeGreaterThanOrEqual(
      cost("openai:gpt-6-astra", 100_000, "ultrafast")
    );
  });

  test("prices Ultrafast at 6x Standard in both context bands", () => {
    // gpt-6-luna has no Ultrafast card and falls back to the same 6x multiplier.
    for (const model of ["openai:gpt-6-astra", "openai:gpt-6.1-sol", "openai:gpt-6-luna"]) {
      for (const inputTokens of [100_000, 300_000]) {
        expect(cost(model, inputTokens, "ultrafast")).toBeCloseTo(6 * cost(model, inputTokens), 9);
      }
      expect(cost(model, 100_000, "ultrafast")).toBeGreaterThan(cost(model, 100_000, "fast"));
    }
  });

  // https://developers.openai.com/api/docs/models/gpt-6.2-sol: "Fast mode costs twice the
  // Standard rate for the same context length"; Ultrafast is 3x through 2027-02-28 and 6x
  // after. Xum prices the 6x list rate (never under-count), and GPT-6.2 has no Flex rate.
  test("prices GPT-6.2 Fast at 2x and Ultrafast at 6x in both bands, Flex at Standard", () => {
    for (const model of ["openai:gpt-6.2-sol", "openai:gpt-6.2-astra"]) {
      for (const inputTokens of [100_000, 300_000]) {
        const standard = cost(model, inputTokens);
        expect(cost(model, inputTokens, "priority")).toBeCloseTo(2 * standard, 9);
        expect(cost(model, inputTokens, "ultrafast")).toBeCloseTo(6 * standard, 9);
        expect(cost(model, inputTokens, "flex")).toBe(standard);
      }
    }
  });

  // https://developers.openai.com/api/docs/models/gpt-6.3-astra: "Fast mode costs twice the
  // Standard rate for the same context length"; it has no Ultrafast or Flex rate. A reported
  // Ultrafast response still prices at the 6x fallback, so it is never under-counted.
  test("prices GPT-6.3 Astra Fast at 2x in both bands, Flex at Standard, Ultrafast at 6x", () => {
    const model = "openai:gpt-6.3-astra";
    for (const inputTokens of [100_000, 300_000]) {
      const standard = cost(model, inputTokens);
      expect(cost(model, inputTokens, "priority")).toBeCloseTo(2 * standard, 9);
      expect(cost(model, inputTokens, "flex")).toBe(standard);
      expect(cost(model, inputTokens, "ultrafast")).toBeCloseTo(6 * standard, 9);
    }
  });

  test("keeps included costs at zero whatever tier was reported", () => {
    const usage = createDisplayUsage(
      { inputTokens: 100_000, outputTokens: 1_000 },
      "openai:gpt-6.1-sol",
      {
        openai: { serviceTier: "priority" },
        mux: { costsIncluded: true },
      }
    );
    expect(getTotalCost(usage)).toBe(0);
  });

  test("resolves the same tier rates for dated snapshots and metadata-model overrides", () => {
    const base = cost("openai:gpt-6.1-sol", 100_000, "fast");
    expect(cost("openai:gpt-6.1-sol-2026-09-01", 100_000, "fast")).toBe(base);
    const viaOverride = createDisplayUsage(
      { inputTokens: 100_000, outputTokens: 1_000 },
      "coder:openai/gpt-6.1-sol",
      tierMetadata("fast"),
      "openai:gpt-6.1-sol"
    );
    expect(getTotalCost(viaOverride)).toBe(base);
  });
});

test.each([
  ["anthropic:claude-opus-5-6", 0.4, 0.5, 0.02, 2],
  ["anthropic:claude-sonnet-5-6", 0.2, 0.25, 0.01, 1],
] as const)("prices 100K tokens in each %s usage class", (model, input, write, read, output) => {
  const usage = createDisplayUsage(
    { inputTokens: 300_000, cachedInputTokens: 100_000, outputTokens: 100_000 },
    model,
    { anthropic: { cacheCreationInputTokens: 100_000 } }
  );
  expect(usage?.input.cost_usd).toBeCloseTo(input, 10);
  expect(usage?.cacheCreate.cost_usd).toBeCloseTo(write, 10);
  expect(usage?.cached.cost_usd).toBeCloseTo(read, 10);
  expect(usage?.output.cost_usd).toBeCloseTo(output, 10);
});

describe("Anthropic Fast mode pricing", () => {
  const display = (model: string, speed?: string) => {
    const usage = createDisplayUsage(
      { inputTokens: 300_000, outputTokens: 1_000, cachedInputTokens: 50_000 },
      model,
      speed === undefined ? undefined : { anthropic: { usage: { speed } } }
    );
    if (usage === undefined) throw new Error("expected display usage");
    return usage;
  };
  const total = (usage: Parameters<typeof getTotalCost>[0]) => {
    const value = getTotalCost(usage);
    if (value === undefined) throw new Error("expected a priced total");
    return value;
  };

  test("prices the speed Anthropic reported at 2x across every token class", () => {
    for (const model of [
      "anthropic:claude-fable-5-2",
      "anthropic:claude-mythos-5-2",
      "anthropic:claude-opus-5-6",
      "anthropic:claude-opus-5-5",
      "anthropic:claude-opus-4-8",
    ]) {
      const standard = display(model, "standard");
      const fast = display(model, "fast");
      expect(total(standard)).toBe(total(display(model)));
      expect(fast.serviceTier).toBe("fast");
      expect(standard.serviceTier).toBeUndefined();
      expect(fast.input.cost_usd).toBeCloseTo(2 * (standard.input.cost_usd ?? NaN), 12);
      expect(fast.cached.cost_usd).toBeCloseTo(2 * (standard.cached.cost_usd ?? NaN), 12);
      expect(fast.output.cost_usd).toBeCloseTo(2 * (standard.output.cost_usd ?? NaN), 12);
    }
  });

  test("reprices a stored Fast turn at Fast rates", () => {
    const fast = display("anthropic:claude-opus-5-5", "fast");
    expect(total(recomputeUsageCosts(fast, "anthropic:claude-opus-5-5"))).toBeCloseTo(
      total(fast),
      12
    );
  });
});

describe("repricing keeps the billed service tier (#4787)", () => {
  // o4-mini has Fast and Flex rates but no long-context tier, so its session
  // aggregates are repriced rather than preserved.
  const MODEL = "openai:o4-mini";
  const priced = (model: string, tier?: string) => {
    const usage = createDisplayUsage(
      { inputTokens: 100_000, outputTokens: 1_000 },
      model,
      tier === undefined ? undefined : { openai: { serviceTier: tier } }
    );
    if (usage === undefined) throw new Error("expected display usage");
    return usage;
  };
  const total = (usage: Parameters<typeof getTotalCost>[0]) => {
    const value = getTotalCost(usage);
    if (value === undefined) throw new Error("expected a priced total");
    return value;
  };

  test("reprices a Fast or Flex request at the tier it was billed at", () => {
    expect(total(priced("openai:gpt-6.1-sol", "priority"))).toBeGreaterThan(
      total(priced("openai:gpt-6.1-sol"))
    );
    for (const tier of ["priority", "flex"]) {
      const usage = priced("openai:gpt-6.1-sol", tier);
      expect(total(recomputeUsageCosts(usage, "openai:gpt-6.1-sol"))).toBeCloseTo(total(usage), 12);
    }
  });

  test("the billed tier survives the session-usage schema", () => {
    for (const [model, tier] of [
      ["openai:gpt-6.1-sol", "priority"],
      ["openai:gpt-6-astra", "ultrafast"],
    ] as const) {
      const usage = priced(model, tier);
      const parsed = ChatUsageDisplaySchema.parse(usage);
      expect(total(recomputeUsageCosts(parsed, model))).toBeCloseTo(total(usage), 12);
    }
  });

  test("reprices an aggregate of one tier at that tier", () => {
    const aggregate = sumUsageHistory([priced(MODEL, "priority"), priced(MODEL, "priority")]);
    if (aggregate === undefined) throw new Error("expected an aggregate");
    const repriced = recomputeUsageCosts(aggregate, MODEL, { aggregatedUsage: true });
    expect(repriced.hasUnknownCosts).toBeUndefined();
    expect(total(repriced)).toBeCloseTo(total(aggregate), 12);
  });

  test("keeps the recorded costs of an aggregate that mixes tiers", () => {
    const aggregate = sumUsageHistory([priced(MODEL, "priority"), priced(MODEL)]);
    if (aggregate === undefined) throw new Error("expected an aggregate");
    expect(recomputeUsageCosts(aggregate, MODEL, { aggregatedUsage: true })).toEqual(aggregate);
  });

  test("an unpriced model's sum keeps its unknown-pricing flag through the schema", () => {
    const unpriced = () =>
      createDisplayUsage(
        { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
        "openai:some-unknown-model"
      )!;
    // Merging turns the unknown costs into numeric partial sums; only the flag remains.
    const merged = ChatUsageDisplaySchema.parse(sumUsageHistory([unpriced(), unpriced()]));
    expect(sumUsageHistory([merged])?.hasUnknownCosts).toBe(true);
  });
});
