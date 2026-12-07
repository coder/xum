import type { ProviderModelEntry } from "@/common/orpc/types";
import { describe, expect, test } from "bun:test";

import {
  createGatewayRouting,
  isGatewayModelAccessibleFromAuthoritativeCatalog,
  isProviderModelAccessibleFromAuthoritativeCatalog,
  readCoderCatalogState,
} from "./gatewayModelCatalog";

describe("gatewayModelCatalog", () => {
  test("treats non-Copilot providers as permissive even with custom model lists", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "openrouter",
        "openai/gpt-5",
        ["team-only-model"],
        undefined
      )
    ).toBe(true);
  });

  test("treats an empty Copilot catalog as permissive", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog("github-copilot", "gpt-5.5", [], undefined)
    ).toBe(true);
  });

  test("treats malformed Copilot catalog entries as missing", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "gpt-5.5",
        [null as unknown as string],
        undefined
      )
    ).toBe(true);
  });

  test("treats blank Copilot catalog strings as missing", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "gpt-5.5",
        ["   "],
        undefined
      )
    ).toBe(true);
  });

  test("matches Copilot Claude ids after dot-vs-dash normalization", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "claude-opus-4-6",
        ["claude-opus-4.6"],
        undefined
      )
    ).toBe(true);
  });

  test("does not match unrelated Copilot Claude ids after normalization", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "claude-opus-4-6",
        ["claude-sonnet-4.5"],
        undefined
      )
    ).toBe(false);
  });

  test("rejects direct Copilot model ids missing from the authoritative catalog", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "gpt-5.5",
        ["gpt-5.4-mini"],
        undefined
      )
    ).toBe(false);
  });

  test("accepts Coder models present in the discovered bridge catalog", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
        ["anthropic/claude-sonnet-4-5", "openai/gpt-5"]
      )
    ).toBe(true);
  });

  test("rejects Coder models absent from the discovered bridge catalog", () => {
    // The AI Bridge only serves models its upstreams expose: a model missing
    // from the catalog (and not explicitly configured) must not be routed
    // through Coder — it should fall back to a configured direct provider.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-opus-4-1",
        ["openai/gpt-5"],
        ["openai/gpt-5"]
      )
    ).toBe(false);
    // A catalog ID is routable without a configured `models` row.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-opus-4-1",
        ["openai/gpt-5"],
        ["anthropic/claude-opus-4-1"]
      )
    ).toBe(true);
  });

  test("accepts manually added Coder models alongside a discovered catalog", () => {
    // Manual entries are user-managed additions to `models`; they stay
    // routable even though the server catalog does not list them.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/my-manual-model",
        ["anthropic/my-manual-model", "openai/gpt-5"],
        ["openai/gpt-5"]
      )
    ).toBe(true);
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/my-manual-model",
        [{ id: "anthropic/my-manual-model", contextWindowTokens: 200000 }],
        ["openai/gpt-5"]
      )
    ).toBe(true);
  });

  test("treats an empty Coder catalog as exhaustive (nothing accessible)", () => {
    // Disconnect/discovery always overwrite the catalog — an empty list means
    // the bridge exposed no models (e.g. not entitled), not that discovery is
    // pending.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        [],
        []
      )
    ).toBe(false);
  });

  test("treats a missing Coder catalog as unknown (fail open)", () => {
    // Login deletes the catalog key and discovery only persists conclusive
    // results: a missing catalog means "unknown" (discovery pending or failed
    // transiently), and blocking would strand routing until the next login
    // even after the bridge recovers.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        undefined,
        undefined
      )
    ).toBe(true);
  });

  test("fails open for Coder when only manual entries exist (catalog unknown)", () => {
    // A fresh login leaves manual entries in `models` but deletes the
    // catalog: the manual-only list must NOT read as an exhaustive catalog,
    // or discovered models would be blocked during the discovery window.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        ["anthropic/my-manual-model"],
        undefined
      )
    ).toBe(true);
  });

  test("honors Coder removals even while the catalog is unknown", () => {
    // Regression: a re-login deletes discoveredModels; if discovery then
    // fails transiently, the fail-open branch must still honor the durable
    // removedModels exclusions — otherwise routePriority could route a model
    // the user explicitly removed through Coder instead of the configured
    // direct fallback.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        undefined,
        undefined,
        ["anthropic/claude-sonnet-4-5"]
      )
    ).toBe(false);
    // Manual-only models list (catalog unknown): same exclusion applies.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        ["anthropic/my-manual-model"],
        undefined,
        ["anthropic/claude-sonnet-4-5"]
      )
    ).toBe(false);
    // Non-removed models keep the fail-open behavior.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        undefined,
        undefined,
        ["openai/other-model"]
      )
    ).toBe(true);
    // A removal wins even over a catalog listing and a `models` row.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        ["anthropic/claude-sonnet-4-5"],
        ["anthropic/claude-sonnet-4-5"],
        ["anthropic/claude-sonnet-4-5"]
      )
    ).toBe(false);
    // The gateway-form wrapper passes the exclusions through.
    expect(
      isGatewayModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-sonnet-4-5",
        undefined,
        undefined,
        ["anthropic/claude-sonnet-4-5"]
      )
    ).toBe(false);
  });

  test("fails open for a Coder instance with no listed model while the catalog is partial", () => {
    // #5659: a refresh loaded anthropic's catalog while openai's kept failing.
    const partial = (modelId: string, removedModels?: string[]) =>
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        modelId,
        undefined,
        ["anthropic/claude-sonnet-4-5"],
        removedModels,
        true
      );
    expect(partial("anthropic/claude-sonnet-4-5")).toBe(true);
    // A loaded instance stays gated by its own list.
    expect(partial("anthropic/claude-opus-4-6")).toBe(false);
    expect(partial("openai/gpt-5")).toBe(true);
    expect(partial("openai/gpt-5", ["openai/gpt-5"])).toBe(false);
    // A fully loaded catalog still reads no listed model as no models.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog("coder", "openai/gpt-5", undefined, [
        "anthropic/claude-sonnet-4-5",
      ])
    ).toBe(false);
  });

  test("reads the entries a partly failed refresh kept as a partial Coder catalog", () => {
    // Raw providers.jsonc after such a refresh, and what ProviderService sends
    // the frontend for it: both must gate the same way.
    const raw = { coder: { staleDiscoveredModels: ["anthropic/claude-sonnet-4-5"] } };
    const sent = {
      coder: { discoveredModels: ["anthropic/claude-sonnet-4-5"], catalogPartial: true },
    };
    for (const config of [raw, sent]) {
      const routing = createGatewayRouting(config);
      expect(routing.isGatewayModelAccessible("coder", "anthropic/claude-sonnet-4-5")).toBe(true);
      expect(routing.isGatewayModelAccessible("coder", "anthropic/claude-opus-4-6")).toBe(false);
      expect(routing.isGatewayModelAccessible("coder", "openai/gpt-5")).toBe(true);
    }
    // No kept entry: the catalog is unknown, not partial and empty.
    expect(readCoderCatalogState({ staleDiscoveredModels: [] })).toEqual({
      models: undefined,
      partial: false,
    });
    // A loaded catalog wins over a leftover marker.
    expect(
      readCoderCatalogState({ discoveredModels: [], staleDiscoveredModels: ["openai/gpt-5"] })
    ).toEqual({ models: [], partial: false });
  });

  test("accepts bare Gemini ids listed as models/<id> in a Coder catalog; removals stay exact", () => {
    const catalog = ["agents-google/models/gemini-3.8-flash"];
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "agents-google/gemini-3.8-flash",
        undefined,
        catalog
      )
    ).toBe(true);
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "agents-google/gemini-3.8-pro",
        undefined,
        catalog
      )
    ).toBe(false);
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "agents-google/gemini-3.8-flash",
        undefined,
        catalog,
        ["agents-google/gemini-3.8-flash"]
      )
    ).toBe(false);
    // Tombstones are exact: removing the models/ form does not hide the bare id.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "agents-google/gemini-3.8-flash",
        undefined,
        catalog,
        ["agents-google/models/gemini-3.8-flash"]
      )
    ).toBe(true);
  });

  // #5660: Anthropic-type gateways list dated snapshot ids only. A dated entry satisfies the
  // undated id the built-in model sends; removals stay exact, as for the Gemini alias.
  test("accepts an undated id whose -YYYYMMDD snapshot is in a Coder catalog; removals stay exact", () => {
    const catalog = ["anthropic/claude-haiku-4-5-20251001"];
    const check = (modelId: string, removed?: string[]) =>
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        modelId,
        undefined,
        catalog,
        removed
      );
    expect(check("anthropic/claude-haiku-4-5")).toBe(true);
    expect(check("anthropic/claude-haiku-4-5-20251001")).toBe(true);
    // Only a full 8-digit date suffix counts, and only on the same id.
    expect(check("anthropic/claude-haiku-4")).toBe(false);
    expect(check("anthropic/claude-haiku-4-5-2025")).toBe(false);
    expect(check("other/claude-haiku-4-5")).toBe(false);
    // Only Claude ids: another family's upstream need not serve an undated alias.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog("coder", "corp/gpt-6.1-sol", undefined, [
        "corp/gpt-6.1-sol-20260930",
      ])
    ).toBe(false);
    // A bare Claude id (no gateway provider name).
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog("coder", "claude-haiku-4-5", undefined, [
        "claude-haiku-4-5-20251001",
      ])
    ).toBe(true);
    // A custom gateway provider name before the Claude id.
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "claude-aws-us-east-2/claude-haiku-4-5",
        undefined,
        ["claude-aws-us-east-2/claude-haiku-4-5-20251001"]
      )
    ).toBe(true);
    expect(check("anthropic/claude-haiku-4-5", ["anthropic/claude-haiku-4-5"])).toBe(false);
    expect(check("anthropic/claude-haiku-4-5", ["anthropic/claude-haiku-4-5-20251001"])).toBe(true);
  });

  test("gates Coder routing on the catalog whether models is missing, empty, or manual-only", () => {
    // The catalog verdict must not depend on the shape of `models`: missing
    // (hand-edited config), empty, or holding only unrelated manual entries.
    for (const models of [undefined, [], ["anthropic/my-manual-model"]]) {
      expect(
        isProviderModelAccessibleFromAuthoritativeCatalog("coder", "openai/gpt-5", models, [
          "openai/gpt-5",
        ])
      ).toBe(true);
      expect(
        isProviderModelAccessibleFromAuthoritativeCatalog(
          "coder",
          "anthropic/claude-sonnet-4-5",
          models,
          ["openai/gpt-5"]
        )
      ).toBe(false);
    }
  });

  test("treats a malformed Coder models value as no explicit additions", () => {
    // Hand-edited providers.jsonc can hold a non-array `models`; routing must not throw.
    const malformed = { id: "anthropic/claude-x" } as unknown as ProviderModelEntry[];
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "coder",
        "anthropic/claude-x",
        malformed,
        []
      )
    ).toBe(false);
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog("coder", "anthropic/claude-x", malformed, [
        "anthropic/claude-x",
      ])
    ).toBe(true);
  });

  test("accepts Codex models when the Copilot catalog includes them", () => {
    expect(
      isProviderModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "gpt-5.3-codex",
        ["gpt-5.3-codex"],
        undefined
      )
    ).toBe(true);
  });

  test("keeps the gateway-specific helper behavior aligned", () => {
    expect(
      isGatewayModelAccessibleFromAuthoritativeCatalog(
        "github-copilot",
        "gpt-5.5",
        ["gpt-5.4-mini"],
        undefined
      )
    ).toBe(false);
  });
});
