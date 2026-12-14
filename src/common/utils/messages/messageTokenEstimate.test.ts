import { describe, expect, it } from "bun:test";

import { createMuxMessage } from "@/common/types/message";

import { estimateMuxMessageTokens } from "./messageTokenEstimate";
import { renderPluginHookContextEntry } from "./pluginHookContext";

describe("estimateMuxMessageTokens", () => {
  it("grows with message content size", () => {
    const small = estimateMuxMessageTokens(createMuxMessage("s", "user", "hi"));
    const large = estimateMuxMessageTokens(createMuxMessage("l", "user", "x".repeat(4_000)));
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(small + 500);
  });

  it("counts the rendered hook context the request adds to a user row", () => {
    // Compaction cuts and fits must see the provider-visible size, not only the typed parts.
    const plain = createMuxMessage("u1", "user", "fix the bug");
    const entry = { pluginId: "notes", text: "x".repeat(4_000) };
    const hooked = createMuxMessage("u1", "user", "fix the bug", { pluginHookContext: [entry] });

    expect(
      estimateMuxMessageTokens(hooked) - estimateMuxMessageTokens(plain)
    ).toBeGreaterThanOrEqual(Math.floor(renderPluginHookContextEntry(entry).length / 4));
  });
});
