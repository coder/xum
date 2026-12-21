import Testing
@testable import Xum

struct ThinkingPolicyTests {
    private let six: [ThinkingLevel] = [.off, .low, .medium, .high, .xhigh, .max]
    private let fiveNoOff: [ThinkingLevel] = [.low, .medium, .high, .xhigh, .max]
    private let fiveNoMax: [ThinkingLevel] = [.off, .low, .medium, .high, .xhigh]
    private let four: [ThinkingLevel] = [.off, .low, .medium, .high]

    @Test func museWonderHasNoOffButKeepsXhighAndMax() {
        for id in ["meta:muse-wonder-1.0", "openrouter:meta/muse-wonder-1.0"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoOff)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.xhigh, for: id) == .xhigh)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .max)
        }
        #expect(ThinkingPolicy.clamp(.off, for: "meta:muse-wonder-1.0-custom") == .off)
        #expect(ThinkingPolicy.clamp(.max, for: "meta:muse-wonder-full") == .high)
    }

    @Test func gpt6LunaKeepsOffAndNativeMaxAcrossPrefixes() {
        for id in ["openai:gpt-6-luna", "coder:openai/gpt-6-luna", "openrouter:openai/gpt-6-luna-2026-09-22"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .off)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .max)
        }
        #expect(ThinkingPolicy.clamp(.max, for: "openai:gpt-6-luna-mini") == .high)
    }

    @Test func gpt56FamilyGetsAllSixLevelsAndOtherGptIdsStayDefault() {
        for id in ["openai:gpt-5.6", "openai:gpt-5.6-sol", "openai:gpt-5.6-terra", "openai:gpt-5.6-luna"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
            #expect(ThinkingPolicy.clamp(.xhigh, for: id) == .xhigh)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .max)
        }
        for id in ["openai:gpt-5.6-cyber", "openai:gpt-5.5"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == four)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .high)
        }
    }

    @Test func gpt6AstraHasFiveLevelsNoOff() {
        for id in ["openai:gpt-6-astra", "coder:openai/gpt-6-astra", "openrouter:openai/gpt-6-astra-2026-09-30"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoOff)
        }
        #expect(ThinkingPolicy.clamp(.max, for: "openai:gpt-6-astra") == .max)
        #expect(ThinkingPolicy.clamp(.off, for: "openai:gpt-6-astra") == .low)
    }

    @Test func gpt61SolAndGpt62FollowAstra() {
        for id in [
            "openai:gpt-6.1-sol",
            "coder:openai/gpt-6.1-sol",
            "openai:gpt-6.2-sol",
            "openai:gpt-6.2-astra",
            "openai:gpt-6.3-astra",
            "openrouter:openai/gpt-6.2-sol-2026-11-17",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoOff)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .max)
        }
    }

    @Test func astraVariantsAndOtherGpt6IdsFallThroughToDefault() {
        #expect(ThinkingPolicy.allowedLevels(for: "openai:gpt-6-astra-mini") == four)
        #expect(ThinkingPolicy.allowedLevels(for: "openai:gpt-6") == four)
        #expect(ThinkingPolicy.clamp(.max, for: "openai:gpt-6-astra-mini") == .high)
    }

    @Test func opus45UsesTheDefaultPolicy() {
        #expect(ThinkingPolicy.allowedLevels(for: "anthropic:claude-opus-4-5") == four)
        #expect(ThinkingPolicy.allowedLevels(for: "anthropic:claude-opus-4-5-20251101") == four)
    }

    @Test func opus46HasFiveLevelsIncludingXhigh() {
        for id in ["anthropic:claude-opus-4-6", "anthropic:claude-opus-4-6-20260201", "coder:anthropic/claude-opus-4-6"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoMax)
        }
    }

    @Test func opus47AndNewerHaveAllSixLevels() {
        for id in [
            "anthropic:claude-opus-4-7",
            "anthropic:claude-opus-4-7-20260416",
            "anthropic:claude-opus-4-8",
            "anthropic:claude-opus-5",
            "anthropic:claude-opus-5-0",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
        }
    }

    @Test func alwaysThinkingClaudeModelsHaveNoOff() {
        for id in [
            "anthropic:claude-fable-5",
            "anthropic:claude-fable-5-1",
            "anthropic:claude-mythos-5",
            "anthropic:claude-mythos-5-1",
            "anthropic:claude-fable-5-2",
            "anthropic:claude-mythos-5-2",
            "anthropic:claude-opus-5-6",
            "anthropic:claude-sonnet-5-6",
            "coder:anthropic/claude-sonnet-5-6",
            "bedrock:global.anthropic.claude-opus-5-6",
            "anthropic:claude-opus-5-5",
            "anthropic:claude-opus-5-5-20260922",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoOff)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
        }
    }

    @Test func sonnet5HasAllSixLevels() {
        for id in ["anthropic:claude-sonnet-5", "anthropic:claude-sonnet-5-20260630", "coder:anthropic/claude-sonnet-5"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
        }
    }

    @Test func sonnet55KeepsOffButOpus55DoesNot() {
        for id in [
            "anthropic:claude-sonnet-5-5",
            "anthropic:claude-sonnet-5-5-20261001",
            "coder:anthropic/claude-sonnet-5-5",
            "bedrock:anthropic.claude-sonnet-5-5",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .off)
        }
        #expect(ThinkingPolicy.clamp(.off, for: "anthropic:claude-opus-5-5") == .low)
    }

    @Test func haiku55HasAllSixLevelsButHaiku45StaysDefault() {
        for id in ["anthropic:claude-haiku-5-5", "coder:anthropic/claude-haiku-5-5", "bedrock:anthropic.claude-haiku-5-5"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == six)
            #expect(ThinkingPolicy.clamp(.off, for: id) == .off)
        }
        #expect(ThinkingPolicy.allowedLevels(for: "anthropic:claude-haiku-4-5") == four)
    }

    @Test func sonnet46HasFiveLevelsIncludingXhigh() {
        for id in ["anthropic:claude-sonnet-4-6", "anthropic:claude-sonnet-4-6-20260201", "coder:anthropic/claude-sonnet-4-6"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == fiveNoMax)
        }
    }

    @Test func gemini31ProHasOnlyLowAndHigh() {
        #expect(ThinkingPolicy.allowedLevels(for: "google:gemini-3.1-pro-preview") == [.low, .high])
    }

    @Test func gemini4ArgonAndCarbonHaveNoOff() {
        for id in ["google:gemini-4-argon", "openrouter:google/gemini-4-argon", "google:gemini-4-carbon"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .medium, .high])
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.medium, for: id) == .medium)
            #expect(ThinkingPolicy.clamp(.xhigh, for: id) == .high)
        }
    }

    @Test func gemini4NeonAndHydrogenAddNativeXhigh() {
        for id in [
            "google:gemini-4-neon",
            "google-vertex:gemini-4-neon",
            "google:gemini-4-hydrogen",
            "openrouter:google/gemini-4-hydrogen",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .medium, .high, .xhigh])
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.xhigh, for: id) == .xhigh)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .xhigh)
        }
    }

    @Test func olderGeminiFlashTiersKeepOff() {
        for id in [
            "google:gemini-3.5-flash",
            "google:gemini-3.5-flash-001",
            "google:gemini-3.5-flash-latest",
            "google:gemini-3.5-flash-preview",
            "openrouter:google/gemini-3.5-flash",
            "google:gemini-3.6-flash",
            "openrouter:google/gemini-3.6-flash",
            "google:gemini-3.6-flash-001",
            "google:gemini-3.7-flash",
            "openrouter:google/gemini-3.7-flash",
            "google:gemini-3.7-flash-001",
            "google:gemini-3-flash",
            "google:gemini-3-flash-001",
            "google:gemini-3-flash-preview",
            "google:gemini-3-flash-preview-20251217",
            "google:gemini-3-flash-preview-latest",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == four)
        }
    }

    @Test func gemini38FlashHasNoOff() {
        for id in ["google:gemini-3.8-flash", "openrouter:google/gemini-3.8-flash", "google:gemini-3.8-flash-001"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .medium, .high])
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.xhigh, for: id) == .high)
        }
    }

    @Test func kimiK3IsFixedAtMax() {
        #expect(ThinkingPolicy.allowedLevels(for: "moonshotai:kimi-k3") == [.max])
        #expect(ThinkingPolicy.allowedLevels(for: "openrouter:moonshotai/kimi-k3") == [.max])
        #expect(ThinkingPolicy.allowedLevels(for: "moonshotai:kimi-k3-turbo") == four)
    }

    @Test func otherProvidersUseTheDefaultPolicy() {
        #expect(ThinkingPolicy.allowedLevels(for: "anthropic:claude-opus-4") == four)
        #expect(ThinkingPolicy.allowedLevels(for: "google:gemini-2.0-flash-thinking") == four)
    }

    @Test func allowedLevelsPassThroughForDefaultPolicyModels() {
        for level in ThinkingLevel.allCases where level != .xhigh && level != .max {
            #expect(ThinkingPolicy.clamp(level, for: "anthropic:claude-opus-4") == level)
            #expect(ThinkingPolicy.clamp(level, for: "anthropic:claude-opus-4-5") == level)
        }
        #expect(ThinkingPolicy.clamp(.off, for: "anthropic:claude-opus-4-5-20251101") == .off)
    }

    @Test func xhighRequestsClampToHighWithoutNativeXhigh() {
        #expect(ThinkingPolicy.clamp(.xhigh, for: "anthropic:claude-opus-4-5") == .high)
        #expect(ThinkingPolicy.clamp(.xhigh, for: "anthropic:claude-sonnet-4-5") == .high)
    }

    @Test func opus46AndSonnet46AllowEveryPolicyLevel() {
        for level in ThinkingLevel.allCases where level != .max {
            #expect(ThinkingPolicy.clamp(level, for: "anthropic:claude-opus-4-6") == level)
            #expect(ThinkingPolicy.clamp(level, for: "anthropic:claude-sonnet-4-6") == level)
        }
    }

    @Test func grok41FastIsABinaryLadder() {
        let id = "xai:grok-4-1-fast"
        #expect(ThinkingPolicy.allowedLevels(for: id) == [.off, .high])
        #expect(ThinkingPolicy.clamp(.off, for: id) == .off)
        for level in [ThinkingLevel.low, .medium, .high, .xhigh, .max] {
            #expect(ThinkingPolicy.clamp(level, for: id) == .high)
        }
    }

    @Test func grok45TopsOutAtHigh() {
        #expect(ThinkingPolicy.allowedLevels(for: "xai:grok-4.5") == [.low, .medium, .high])
        #expect(ThinkingPolicy.clamp(.off, for: "xai:grok-4.5") == .low)
        #expect(ThinkingPolicy.clamp(.max, for: "xai:grok-4.5") == .high)
    }

    @Test func grok46And47AddNativeXhigh() {
        for id in ["xai:grok-4.6", "xai:grok-4.7"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .medium, .high, .xhigh])
            #expect(ThinkingPolicy.clamp(.off, for: id) == .low)
            #expect(ThinkingPolicy.clamp(.max, for: id) == .xhigh)
        }
    }

    @Test func glm53OffersOnlyForcedThinkingEfforts() {
        for id in ["glm-5.3-flash", "zai:glm-5.3", "zai:glm-5.3-flash-2026-08-26"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .high, .max])
        }
        #expect(ThinkingPolicy.clamp(.off, for: "zai:glm-5.3-flash") == .low)
        #expect(ThinkingPolicy.clamp(.medium, for: "zai:glm-5.3-flash") == .low)
        #expect(ThinkingPolicy.clamp(.xhigh, for: "zai:glm-5.3-flash") == .high)
    }

    @Test func selfHostedGlm53IdsWithDeploymentTagsMatchInAnyCase() {
        for id in [
            "omlx:GLM-5.3-Flash-oQ4e-mtp",
            "omlx:GLM-5.3-Flash-oQ3.5e-mtp",
            "lmstudio:mlx-community/GLM-5.3-Flash-MLX-4bit",
            "ollama:glm-5.3-flash:q4_K_M",
            "vllm:zai-org/GLM-5.3-FP8",
        ] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == [.low, .high, .max])
        }
    }

    @Test func glm53NamedVariantsStayDefault() {
        for id in ["zai:glm-5.3-flashx", "omlx:GLM-5.3-FlashX-4bit", "omlx:GLM-5.3-Air"] {
            #expect(ThinkingPolicy.allowedLevels(for: id) == four)
        }
    }
}
