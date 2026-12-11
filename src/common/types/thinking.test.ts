import { describe, expect, test } from "bun:test";
import {
  anthropicSupportsNativeXhigh,
  coerceThinkingLevel,
  getAnthropicEffort,
  getOpenAIReasoningEffort,
  getThinkingDisplayLabel,
  getThinkingOptionLabel,
  isGpt6LunaModel,
  openaiGptTier,
  openaiRejectsDisabledReasoning,
  openaiSupportsNativeMaxEffort,
  openaiSupportsProMode,
  parseThinkingInput,
} from "./thinking";

describe("Gemini thinking labels", () => {
  test("labels Neon's and Hydrogen's native xhigh as XHIGH and keeps other Gemini models at MAX", () => {
    expect(getThinkingDisplayLabel("xhigh", "google:gemini-4-neon")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "google:gemini-4-hydrogen")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "google-vertex:gemini-4-neon")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "google:gemini-4-carbon")).toBe("MAX");
  });
});

describe("Muse Wonder thinking labels", () => {
  test("distinguishes native xhigh from max without changing other model labels", () => {
    expect(getThinkingDisplayLabel("xhigh", "meta:muse-wonder-1.0")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("max", "meta:muse-wonder-1.0")).toBe("MAX");
    expect(getThinkingDisplayLabel("xhigh", "meta:muse-wonder-1.0-custom")).toBe("MAX");
  });
});

describe("getThinkingDisplayLabel", () => {
  test("returns MAX for xhigh/max on Anthropic models", () => {
    expect(getThinkingDisplayLabel("xhigh", "anthropic:claude-opus-4-6")).toBe("MAX");
    expect(getThinkingDisplayLabel("max", "anthropic:claude-opus-4-6")).toBe("MAX");
    expect(getThinkingDisplayLabel("xhigh", "openrouter:anthropic/claude-opus-4-6")).toBe("MAX");
    expect(getThinkingDisplayLabel("xhigh", "anthropic:claude-opus-4-5")).toBe("MAX");
  });

  test("returns XHIGH for xhigh/max on OpenAI models", () => {
    expect(getThinkingDisplayLabel("xhigh", "openai:gpt-5.2")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("max", "openai:gpt-5.2")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "openrouter:openai/gpt-5.2")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("max", "openrouter:openai/gpt-5.2")).toBe("XHIGH");
  });

  test("returns MAX for max on GPT-6.1 Sol and GPT-6 Luna (native max effort), XHIGH for xhigh", () => {
    expect(getThinkingDisplayLabel("max", "openai:gpt-6.1-sol")).toBe("MAX");
    expect(getThinkingDisplayLabel("xhigh", "openai:gpt-6.1-sol")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("max", "openrouter:openai/gpt-6.1-sol")).toBe("MAX");
    expect(getThinkingDisplayLabel("max", "openai:gpt-6-luna")).toBe("MAX");
  });

  test("returns MAX for max on GPT-6 Astra (native max effort), XHIGH for xhigh", () => {
    expect(getThinkingDisplayLabel("max", "openai:gpt-6-astra")).toBe("MAX");
    expect(getThinkingDisplayLabel("max", "openrouter:openai/gpt-6-astra")).toBe("MAX");
    expect(getThinkingDisplayLabel("xhigh", "openai:gpt-6-astra")).toBe("XHIGH");
    // Unpublished variants keep the legacy display.
    expect(getThinkingDisplayLabel("max", "openai:gpt-6-astra-mini")).toBe("XHIGH");
  });

  test("returns XHIGH for xhigh on Grok 4.6/4.7 (native effort), MAX on Grok 4.5", () => {
    expect(getThinkingDisplayLabel("xhigh", "xai:grok-4.7")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "openrouter:xai/grok-4.7")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "xai:grok-4.6")).toBe("XHIGH");
    expect(getThinkingDisplayLabel("xhigh", "xai:grok-4.5")).toBe("MAX");
  });

  test("returns MAX for xhigh/max when no model specified (default)", () => {
    expect(getThinkingDisplayLabel("xhigh")).toBe("MAX");
    expect(getThinkingDisplayLabel("max")).toBe("MAX");
  });

  test("returns standard labels for non-xhigh levels regardless of model", () => {
    expect(getThinkingDisplayLabel("off", "anthropic:claude-opus-4-6")).toBe("OFF");
    expect(getThinkingDisplayLabel("low", "anthropic:claude-opus-4-6")).toBe("LOW");
    expect(getThinkingDisplayLabel("medium", "anthropic:claude-opus-4-6")).toBe("MED");
    expect(getThinkingDisplayLabel("high", "anthropic:claude-opus-4-6")).toBe("HIGH");
  });
});

describe("getThinkingOptionLabel", () => {
  test("renders max for xhigh on Anthropic models", () => {
    expect(getThinkingOptionLabel("xhigh", "anthropic:claude-opus-4-6")).toBe("max");
  });

  test("renders xhigh for xhigh/max on OpenAI models", () => {
    expect(getThinkingOptionLabel("xhigh", "openai:gpt-5.2")).toBe("xhigh");
    expect(getThinkingOptionLabel("max", "openai:gpt-5.2")).toBe("xhigh");
  });

  test("renders distinct max/xhigh options on GPT-6.1 Sol", () => {
    expect(getThinkingOptionLabel("max", "openai:gpt-6.1-sol")).toBe("max");
    expect(getThinkingOptionLabel("xhigh", "openai:gpt-6.1-sol")).toBe("xhigh");
  });

  test("preserves non-xhigh labels", () => {
    expect(getThinkingOptionLabel("medium", "anthropic:claude-opus-4-6")).toBe("medium");
  });
});

describe("openaiSupportsNativeMaxEffort", () => {
  test("matches GPT-6.1 Sol and GPT-6 Luna including prefixed and dated variants", () => {
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6.1-sol")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("gpt-6.1-sol")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openrouter:openai/gpt-6.1-sol")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6.1-sol-2026-09-29")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-luna")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-luna-2026-09-22")).toBe(true);
  });

  test("rejects other models and named variants", () => {
    expect(openaiSupportsNativeMaxEffort("openai:gpt-5.6-sol-mini")).toBe(false);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-5.5")).toBe(false);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-5.5-pro")).toBe(false);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-5.61")).toBe(false);
    // Removed tiers no longer carry the native max effort.
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-sol")).toBe(false);
  });

  test("matches GPT-6 Astra including prefixed and dated variants", () => {
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-astra")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("gpt-6-astra")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openrouter:openai/gpt-6-astra")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-astra-2026-09-30")).toBe(true);
    expect(openaiSupportsNativeMaxEffort("openai:gpt-6-astra-20260930")).toBe(true);
  });

  test("does not extend the GPT tiers to named variants or other GPT-6 ids", () => {
    for (const model of [
      "openai:gpt-6-astra-mini",
      "openai:gpt-6-astra.1",
      "openai:gpt-6-astral",
      "openai:gpt-6",
      "openai:gpt-6-sol",
      "openai:gpt-6.2",
      "openai:gpt-6.2-terra",
      "openai:gpt-6.2-sol-mini",
    ]) {
      expect(openaiGptTier(model)).toBeUndefined();
      expect(openaiSupportsNativeMaxEffort(model)).toBe(false);
    }
  });

  test("accepts only dated snapshots, not numeric-prefixed qualifiers", () => {
    expect(openaiRejectsDisabledReasoning("gpt-6-astra-2026-09-30")).toBe(true);
    expect(openaiRejectsDisabledReasoning("gpt-6-astra-20260930")).toBe(true);
    expect(openaiRejectsDisabledReasoning("gpt-6.2-sol-2026-11-17")).toBe(true);
    // Numeric-prefixed qualifiers are not dated snapshots and must not inherit
    // Astra's reasoning surface.
    for (const model of [
      "gpt-6-astra-2-mini",
      "gpt-6-astra-2026-preview",
      "gpt-6-astra-2026-09-30-preview",
      "gpt-6-astra-2026",
      "gpt-6.2-astra-2026-11-17-2026-11-17",
    ]) {
      expect(openaiGptTier(model)).toBeUndefined();
      expect(openaiRejectsDisabledReasoning(model)).toBe(false);
    }
  });
});

describe("openaiSupportsProMode", () => {
  test("matches GPT-6.1 Sol and GPT-6 Luna including prefixed and dated variants", () => {
    expect(openaiSupportsProMode("openai:gpt-6.1-sol")).toBe(true);
    expect(openaiSupportsProMode("openai:gpt-6-luna")).toBe(true);
    expect(openaiSupportsProMode("openrouter:openai/gpt-6.1-sol")).toBe(true);
    expect(openaiSupportsProMode("gpt-6-luna-2026-09-22")).toBe(true);
  });

  test("rejects older models and named variants", () => {
    expect(openaiSupportsProMode("openai:gpt-5.5-pro")).toBe(false);
    expect(openaiSupportsProMode("openai:gpt-5.6-sol-mini")).toBe(false);
    expect(openaiSupportsProMode("openai:gpt-5.61")).toBe(false);
    expect(openaiSupportsProMode("openai:gpt-6-sol")).toBe(false);
    expect(openaiSupportsProMode("anthropic:claude-opus-4-7")).toBe(false);
  });

  test("supports Astra and dated snapshots without enabling unpublished variants", () => {
    for (const model of [
      "openai:gpt-6-astra",
      "openrouter:openai/gpt-6-astra",
      "openai:gpt-6-astra-2026-09-03",
      "gpt-6-astra-20260903",
    ]) {
      expect(openaiSupportsProMode(model)).toBe(true);
    }
    for (const model of ["gpt-6", "gpt-6-astra-mini", "gpt-6-astra-2026-preview"]) {
      expect(openaiSupportsProMode(model)).toBe(false);
    }
  });
});

describe("getOpenAIReasoningEffort", () => {
  test("maps max to the native max effort on the GPT-6 tiers only", () => {
    expect(getOpenAIReasoningEffort("max", "openai:gpt-6.1-sol")).toBe("max");
    expect(getOpenAIReasoningEffort("xhigh", "openai:gpt-6.1-sol")).toBe("xhigh");
    expect(getOpenAIReasoningEffort("max", "openai:gpt-6-luna")).toBe("max");
    expect(getOpenAIReasoningEffort("max", "openai:gpt-5.5-pro")).toBe("xhigh");
  });

  test("maps off to the explicit none effort on GPT-6 Luna and GPT-5.5 (omission defaults to medium)", () => {
    expect(getOpenAIReasoningEffort("off", "openai:gpt-6-luna")).toBe("none");
    expect(getOpenAIReasoningEffort("off", "openrouter:openai/gpt-6-luna")).toBe("none");
    // GPT-5.5 documents none through xhigh, so its off is none too.
    expect(getOpenAIReasoningEffort("off", "openai:gpt-5.5")).toBe("none");
    expect(getOpenAIReasoningEffort("off", "openai:gpt-5.5-2026-04-23")).toBe("none");
    // Its Pro id and older models keep the omit-on-off behavior.
    expect(getOpenAIReasoningEffort("off", "openai:gpt-5.5-pro")).toBeUndefined();
    expect(getOpenAIReasoningEffort("off", "openai:gpt-5.4")).toBeUndefined();
  });

  test("keeps the standard mapping for lower levels", () => {
    expect(getOpenAIReasoningEffort("high", "openai:gpt-6-luna")).toBe("high");
    expect(getOpenAIReasoningEffort("low", "openai:gpt-6-luna")).toBe("low");
  });

  // https://developers.openai.com/api/docs/models/gpt-6.2-sol and gpt-6.2-astra:
  // "The API rejects requests that set reasoning effort to `none`." gpt-6.3-astra lists
  // low through max only.
  test("gives GPT-6.1 Sol and GPT-6.2 Astra's surface: native max, off clamps to low, Pro allowed", () => {
    for (const id of [
      "openai:gpt-6.1-sol",
      "openrouter:openai/gpt-6.1-sol",
      "openai:gpt-6.1-sol-2026-09-29",
      "openai:gpt-6.2-sol",
      "openai:gpt-6.2-astra",
      "openai:gpt-6.3-astra-2026-12-11",
      "openrouter:openai/gpt-6.2-sol",
    ]) {
      expect(openaiRejectsDisabledReasoning(id)).toBe(true);
      expect(openaiSupportsProMode(id)).toBe(true);
      expect(getOpenAIReasoningEffort("max", id)).toBe("max");
      expect(getOpenAIReasoningEffort("off", id)).toBe("low");
    }
    // GPT-6.1 Sol must not inherit Luna's "none" (Chat Completions tool clamp)
    // behavior, and variants stay outside it.
    expect(isGpt6LunaModel("openai:gpt-6.1-sol")).toBe(false);
    expect(isGpt6LunaModel("openai:gpt-6.2-sol")).toBe(false);
    expect(openaiRejectsDisabledReasoning("openai:gpt-6.1-sol-mini")).toBe(false);
    expect(openaiRejectsDisabledReasoning("openai:gpt-6-sol")).toBe(false);
  });

  test("gives GPT-6 Astra native max but clamps off to low (it rejects none)", () => {
    expect(openaiRejectsDisabledReasoning("openai:gpt-6-astra")).toBe(true);
    expect(openaiRejectsDisabledReasoning("openai:gpt-6-luna")).toBe(false);
    expect(getOpenAIReasoningEffort("max", "openai:gpt-6-astra")).toBe("max");
    expect(getOpenAIReasoningEffort("xhigh", "openai:gpt-6-astra")).toBe("xhigh");
    expect(getOpenAIReasoningEffort("off", "openai:gpt-6-astra")).toBe("low");
    expect(getOpenAIReasoningEffort("off", "openrouter:openai/gpt-6-astra-2026-09-03")).toBe("low");
    expect(getOpenAIReasoningEffort("medium", "openrouter:openai/gpt-6-astra")).toBe("medium");
    // Unpublished variants keep the legacy mapping.
    expect(getOpenAIReasoningEffort("max", "openai:gpt-6-astra-mini")).toBe("xhigh");
    expect(getOpenAIReasoningEffort("off", "openai:gpt-6-astra-mini")).toBeUndefined();
  });
});

describe("GPT-5.6 catalogue models", () => {
  // Not built in since #5258, but Settings → Models still offers them and OpenAI
  // serves none through native max and Pro mode on the whole family.
  const GPT_56_IDS = [
    "openai:gpt-5.6",
    "openai:gpt-5.6-sol",
    "openai:gpt-5.6-terra",
    "openai:gpt-5.6-luna",
    "openrouter:openai/gpt-5.6-sol",
    "openai:gpt-5.6-sol-2026-07-09",
    "openai:gpt-5.6-sol-20260709",
    // A mappedToModel target written without a provider.
    "gpt-5.6-sol",
  ];

  test("get native max, explicit none, Pro mode, and distinct MAX/XHIGH labels", () => {
    for (const id of GPT_56_IDS) {
      expect(openaiSupportsNativeMaxEffort(id)).toBe(true);
      expect(openaiSupportsProMode(id)).toBe(true);
      expect(getOpenAIReasoningEffort("max", id)).toBe("max");
      expect(getOpenAIReasoningEffort("xhigh", id)).toBe("xhigh");
      expect(getOpenAIReasoningEffort("off", id)).toBe("none");
      expect(getThinkingDisplayLabel("max", id)).toBe("MAX");
      expect(getThinkingDisplayLabel("xhigh", id)).toBe("XHIGH");
      expect(getThinkingOptionLabel("max", id)).toBe("max");
      expect(getThinkingOptionLabel("xhigh", id)).toBe("xhigh");
    }
  });

  test("leave Cyber, unannounced variants, and older GPT models on the legacy surface", () => {
    for (const id of [
      "openai:gpt-5.6-cyber",
      "openai:gpt-5.6-sol-mini",
      "openai:gpt-5.61",
      "openai:gpt-5.5",
      "openai:gpt-5.5-pro",
      "openai:gpt-6-sol",
    ]) {
      expect(openaiSupportsNativeMaxEffort(id)).toBe(false);
      expect(openaiSupportsProMode(id)).toBe(false);
      expect(getOpenAIReasoningEffort("max", id)).toBe("xhigh");
      // GPT-5.5 alone sends its documented none (see getOpenAIReasoningEffort).
      expect(getOpenAIReasoningEffort("off", id)).toBe(
        id === "openai:gpt-5.5" ? "none" : undefined
      );
    }
  });
});

describe("anthropicSupportsNativeXhigh", () => {
  test("reads a dated Opus 4 snapshot as Opus 4, not Opus 4.20", () => {
    for (const id of [
      "anthropic:claude-opus-4-20250514",
      "bedrock:us.anthropic.claude-opus-4-20250514-v1:0",
    ]) {
      expect(anthropicSupportsNativeXhigh(id)).toBe(false);
    }
    for (const id of [
      "anthropic:claude-opus-4-7",
      "anthropic:claude-opus-4-10",
      "anthropic:claude-opus-4-8-20261001",
    ]) {
      expect(anthropicSupportsNativeXhigh(id)).toBe(true);
    }
  });

  test("leaves Claude Mythos Preview at max, which has no xhigh effort", () => {
    expect(anthropicSupportsNativeXhigh("anthropic:claude-mythos-preview")).toBe(false);
    expect(getAnthropicEffort("xhigh", "anthropic:claude-mythos-preview")).toBe("max");
    expect(anthropicSupportsNativeXhigh("anthropic:claude-mythos-5-2")).toBe(true);
  });
});

describe("coerceThinkingLevel", () => {
  test("normalizes shorthand aliases", () => {
    expect(coerceThinkingLevel("med")).toBe("medium");
  });

  test("passes through all canonical levels including max", () => {
    expect(coerceThinkingLevel("off")).toBe("off");
    expect(coerceThinkingLevel("low")).toBe("low");
    expect(coerceThinkingLevel("medium")).toBe("medium");
    expect(coerceThinkingLevel("high")).toBe("high");
    expect(coerceThinkingLevel("xhigh")).toBe("xhigh");
    expect(coerceThinkingLevel("max")).toBe("max");
  });

  test("returns undefined for invalid values", () => {
    expect(coerceThinkingLevel("invalid")).toBeUndefined();
    expect(coerceThinkingLevel(42)).toBeUndefined();
    expect(coerceThinkingLevel(null)).toBeUndefined();
  });
});

describe("parseThinkingInput", () => {
  test.each([
    ["off", "off"],
    ["low", "low"],
    ["med", "medium"],
    ["medium", "medium"],
    ["high", "high"],
    ["max", "max"],
    ["xhigh", "xhigh"],
    ["OFF", "off"],
    ["MED", "medium"],
    ["High", "high"],
  ] as const)("parses named level %s → %s", (input, expected) => {
    expect(parseThinkingInput(input)).toBe(expected);
  });

  // Numeric indices are returned as raw numbers (resolved against model policy at send time)
  test.each([
    ["0", 0],
    ["1", 1],
    ["2", 2],
    ["3", 3],
    ["4", 4],
    ["9", 9],
  ] as const)("parses numeric level %s → %s", (input, expected) => {
    expect(parseThinkingInput(input)).toBe(expected);
  });

  test.each(["-1", "10", "99", "foo", "mediun", "1.5", "", "  "])(
    "returns undefined for invalid input %j",
    (input) => {
      expect(parseThinkingInput(input)).toBeUndefined();
    }
  );

  test("trims whitespace", () => {
    expect(parseThinkingInput("  high  ")).toBe("high");
    // Numeric with whitespace returns a number
    expect(parseThinkingInput(" 2 ")).toBe(2);
  });
});
