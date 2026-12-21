import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";

import { CODER_GATEWAY_PROVIDER_TYPES } from "@/common/constants/coderOAuth";
import { CODEX_OAUTH_ALLOWED_MODELS } from "@/common/constants/codexOAuth";
import { KNOWN_MODELS, MODEL_ABBREVIATIONS } from "@/common/constants/knownModels";
import { PROVIDER_DEFINITIONS } from "@/common/constants/providers";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { openaiCyberAccessProgram } from "@/common/utils/ai/cyberMode";
import { openaiGptTier } from "@/common/types/thinking";

// The iOS app cannot import these tables, so ios/Xum/Kit keeps copies that decide which routes
// and Pro/Cyber modes its Settings offer; a stale copy offers a mode the send path drops.
function swiftSource(file: string): string {
  return readFileSync(path.join(process.cwd(), "ios", "Xum", "Kit", file), "utf8");
}

function swiftBlock(source: string, pattern: RegExp): string {
  const block = pattern.exec(source)?.[1];
  expect(block).toBeDefined();
  return block ?? "";
}

function quoted(block: string): string[] {
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

describe("iOS routing and reasoning-mode mirrors", () => {
  const routing = swiftSource("ProviderRouting.swift");
  const modes = swiftSource("ReasoningModes.swift");

  test("model aliases match MODEL_ABBREVIATIONS", () => {
    const pairs = quoted(
      swiftBlock(routing, /static let compiledAliases: \[String: String\] = \[([\s\S]*?)\n {4}\]/)
    );
    const ios = Object.fromEntries(
      Array.from({ length: pairs.length / 2 }, (_, i) => [pairs[2 * i], pairs[2 * i + 1]])
    );
    expect(ios).toEqual(MODEL_ABBREVIATIONS);
  });

  test("provider definitions match PROVIDER_DEFINITIONS", () => {
    expect(quoted(swiftBlock(routing, /static let order = \[([\s\S]*?)\]/))).toEqual(
      Object.keys(PROVIDER_DEFINITIONS)
    );
    const ios = Object.fromEntries(
      [
        ...routing.matchAll(
          /"([a-z-]+)": (?:direct\("([^"]+)"\)|ProviderDefinition\(displayName: "([^"]+)", kind: \.(\w+)(?:,\s*routes: \[([^\]]*)\])?)/g
        ),
      ].map((m) => [
        m[1],
        {
          displayName: m[2] ?? m[3],
          kind: m[4] ?? "direct",
          routes: m[5] == null ? [] : quoted(m[5]),
        },
      ])
    );
    const web = Object.fromEntries(
      Object.entries(PROVIDER_DEFINITIONS).map(([name, def]) => [
        name,
        {
          displayName: def.displayName,
          kind: def.kind,
          routes: "routes" in def ? [...def.routes] : [],
        },
      ])
    );
    expect(ios).toEqual(web);
  });

  test("Coder gateway provider types match", () => {
    expect(quoted(swiftBlock(routing, /static let coderProviderTypes = \[([^\]]*)\]/))).toEqual([
      ...CODER_GATEWAY_PROVIDER_TYPES,
    ]);
  });

  test("Codex OAuth models match CODEX_OAUTH_ALLOWED_MODELS", () => {
    expect(
      quoted(
        swiftBlock(modes, /static let codexOauthAllowedModels: Set<String> = \[([^\]]*)\]/)
      ).sort()
    ).toEqual([...CODEX_OAUTH_ALLOWED_MODELS].sort());
  });

  test("the Cyber access programs match the web's for every OpenAI model the app knows", () => {
    const pairs = quoted(
      swiftBlock(
        modes,
        /static let cyberAccessProgramByModelId: \[String: String\] = \[([\s\S]*?)\]/
      )
    );
    const ios = new Map(
      Array.from({ length: pairs.length / 2 }, (_, i) => [pairs[2 * i], pairs[2 * i + 1]])
    );
    const providersConfig: ProvidersConfigMap = {
      openai: { apiKeySet: true, isEnabled: true, isConfigured: true, cyberModelEnabled: true },
    };
    const candidates = new Set([
      ...ios.keys(),
      ...[...CODEX_OAUTH_ALLOWED_MODELS].map((id) => `openai:${id}`),
      ...Object.values(KNOWN_MODELS).map((m) => m.id),
      "openai:gpt-6-sol",
      "openai:gpt-6.1-terra",
      "openai:gpt-5.6",
      "openai:gpt-5.6-sol",
      "openai:gpt-5.6-cyber",
    ]);
    for (const model of candidates) {
      expect([model, ios.get(model)]).toEqual([
        model,
        openaiCyberAccessProgram(model, { providersConfig }),
      ]);
    }
  });

  test("the Ultrafast tiers match OPENAI_GPT_TIERS for every GPT tier the app knows", () => {
    const tiers = quoted(
      swiftBlock(swiftSource("ThinkingPolicy.swift"), /openaiGptTiers: Set<String> = \[([^\]]*)\]/)
    );
    expect(tiers.every((tier) => openaiGptTier(tier) != null)).toBe(true);
    expect(
      quoted(
        swiftBlock(
          swiftSource("FastMode.swift"),
          /static let ultrafastTiers: Set<String> = \[([^\]]*)\]/
        )
      ).sort()
    ).toEqual(tiers.filter((tier) => openaiGptTier(tier)?.ultrafast === true).sort());
  });
});
