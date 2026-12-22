import { describe, expect, test } from "bun:test";
import { DEFAULT_THINKING_LEVEL } from "@/common/types/thinking";
import { resolveRunSelection } from "./runSelection";

describe("resolveRunSelection", () => {
  test("a model slug supplies the model, thinking level and Fast speed", () => {
    expect(resolveRunSelection({ model: "claude-opus-5-5-xhigh-fast" })).toEqual({
      model: "anthropic:claude-opus-5-5",
      thinkingLevel: "xhigh",
      serviceTier: "priority",
    });
  });

  test("explicit thinking and speed win over the slug's parts", () => {
    expect(
      resolveRunSelection({
        model: "claude-opus-5-5-xhigh-fast",
        thinking: "low",
        speed: "standard",
      })
    ).toEqual({ model: "anthropic:claude-opus-5-5", thinkingLevel: "low", serviceTier: "default" });
    expect(
      resolveRunSelection({ model: "anthropic:claude-opus-5-5", speed: "fast" }).serviceTier
    ).toBe("priority");
  });

  test("a plain model uses the default thinking level and inherits the speed", () => {
    expect(resolveRunSelection({ model: "anthropic:claude-opus-5-5" })).toEqual({
      model: "anthropic:claude-opus-5-5",
      thinkingLevel: DEFAULT_THINKING_LEVEL,
      serviceTier: undefined,
    });
  });

  test("a numeric thinking index resolves against the chosen model", () => {
    // Opus 5.5 has no "off", so index 0 is its lowest level.
    expect(
      resolveRunSelection({ model: "anthropic:claude-opus-5-5", thinking: "0" }).thinkingLevel
    ).toBe("low");
  });

  test("a service tier is allowed alone but conflicts with any speed", () => {
    expect(
      resolveRunSelection({ model: "anthropic:claude-opus-5-5", serviceTier: "flex" }).serviceTier
    ).toBeUndefined();
    for (const opts of [
      { model: "claude-opus-5-5-xhigh-fast", serviceTier: "flex" as const },
      {
        model: "anthropic:claude-opus-5-5",
        speed: "standard" as const,
        serviceTier: "flex" as const,
      },
    ]) {
      expect(() => resolveRunSelection(opts)).toThrow(/either --speed/);
    }
  });

  test("an unknown model or thinking level fails up front", () => {
    expect(() => resolveRunSelection({ model: "nope-xhigh-fast" })).toThrow(/Invalid model/);
    expect(() =>
      resolveRunSelection({ model: "anthropic:claude-opus-5-5", thinking: "turbo" })
    ).toThrow(/Invalid thinking level/);
  });
});
