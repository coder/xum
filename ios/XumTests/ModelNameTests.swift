import Testing
@testable import Xum

/// Ports src/common/utils/ai/modelDisplay.test.ts: `ModelName.formatName` mirrors
/// `formatModelDisplayName`, `ModelName.compact` mirrors
/// `formatCompactModelDisplayName`, and `ModelName.display` mirrors
/// `formatModelStringForDisplay` (provider prefix stripped, then formatted).
struct ModelNameTests {
    @Test func nilAndEmptyIdsShowModel() {
        #expect(ModelName.display(nil) == "Model")
        #expect(ModelName.display("") == "Model")
        #expect(ModelName.compact(nil) == "Model")
        #expect(ModelName.compact("") == "Model")
    }

    @Test func unknownIdsFallBackToCapitalizedParts() {
        #expect(ModelName.display("acme:some-model") == "Some Model")
        #expect(ModelName.compact("acme:some-model") == "Some Model")
        #expect(ModelName.formatName("custom-model-name") == "Custom Model Name")
    }

    @Test func retiredBuiltInsKeepTheirContextWindows() {
        #expect(ModelName.contextWindow("anthropic:claude-opus-5-5") == 1_000_000)
        #expect(ModelName.contextWindow("anthropic:claude-sonnet-5-5") == 1_000_000)
        #expect(ModelName.contextWindow("openai:gpt-6.2-astra") == 922_000)
    }

    @Test func everyBuiltInShowsTheWebName() {
        let expected: [String: String] = [
            "anthropic:claude-opus-5-6": "Opus 5.6",
            "anthropic:claude-sonnet-5-6": "Sonnet 5.6",
            "anthropic:claude-haiku-5-5": "Haiku 5.5",
            "anthropic:claude-fable-5-2": "Fable 5.2",
            "anthropic:claude-mythos-5-2": "Mythos 5.2",
            "openai:gpt-6.2-sol": "GPT-6.2 Sol",
            "openai:gpt-6-luna": "GPT-6 Luna",
            "openai:gpt-6.3-astra": "GPT-6.3 Astra",
            "google:gemini-3.1-pro-preview": "Gemini 3.1 Pro Preview",
            "google:gemini-3.8-flash": "Gemini 3.8 Flash",
            "google:gemini-4-argon": "Gemini 4 Argon",
            "google:gemini-4-carbon": "Gemini 4 Carbon",
            "google:gemini-4-neon": "Gemini 4 Neon",
            "google:gemini-4-hydrogen": "Gemini 4 Hydrogen",
            "xai:grok-4.7": "Grok 4.7",
            "deepseek:deepseek-v4-pro": "DeepSeek V4 Pro",
            "deepseek:deepseek-v4-flash": "DeepSeek V4 Flash",
            "moonshotai:kimi-k3": "Kimi K3",
            "meta:muse-wonder-1.0": "Muse Wonder 1.0",
            "zai:glm-5.3-flash": "GLM 5.3 Flash",
        ]
        for (id, name) in expected {
            #expect(ModelName.display(id) == name, "\(id)")
        }
    }

    @Test func localQuantizedIdsKeepTheirSuffixLikeTheWeb() {
        // The web has no quantization shortcut: the GLM branch formats the id whole.
        #expect(ModelName.display("omlx:GLM-5.3-Flash-oQ3.5e-mtp") == "GLM 5.3 Flash Oq3.5e Mtp")
    }

    // MARK: compact (formatCompactModelDisplayName)

    @Test func compactKeepsTheDistinguishingGptTier() {
        #expect(ModelName.compact("openai:gpt-5.6-sol") == "Sol")
        #expect(ModelName.compact("openai:gpt-5.6-terra-20260709") == "Terra")
        #expect(ModelName.compact("openai:gpt-5.6-luna-2026-07-09") == "Luna")
    }

    @Test func compactKeepsTheGpt6AstraTierButNotNamedVariants() {
        #expect(ModelName.compact("openai:gpt-6-astra") == "Astra")
        #expect(ModelName.compact("openai:gpt-6-astra-2026-09-30") == "Astra")
        // A hypothetical variant keeps its full name so the qualifier is not lost.
        #expect(ModelName.compact("openai:gpt-6-astra-mini") == "GPT-6 Astra Mini")
    }

    @Test func compactFallsBackToTheFullName() {
        #expect(ModelName.compact("anthropic:claude-opus-5") == "Opus 5")
        #expect(ModelName.compact("anthropic:claude-opus-5-5") == "Opus 5.5")
        #expect(ModelName.compact("openai:gpt-5.3-codex-spark") == "Spark 5.3")
    }

    // MARK: gateway prefixes and snapshot dates (#5661)

    @Test func stripsAGatewayProviderPrefixAndASnapshotDate() {
        #expect(ModelName.formatName("claude-aws-us-east-2/claude-haiku-4-5-20251001") == "Haiku 4.5")
        #expect(ModelName.formatName("anthropic/claude-haiku-4-5-20251001") == "Haiku 4.5")
        #expect(ModelName.formatName("claude-haiku-4-5-20251001") == "Haiku 4.5")
        // Older tier-last ids keep their tier once the date is gone.
        #expect(ModelName.formatName("claude-3-haiku-20240307") == "Haiku 3")
        #expect(ModelName.formatName("claude-3-opus-20240229") == "Opus 3")
        #expect(ModelName.formatName("claude-3-5-sonnet-20241022") == "Sonnet 3.5")
        // A stray leading or trailing slash in a hand-entered id never gives an empty label.
        #expect(ModelName.formatName("/claude-haiku-4-5") == "Haiku 4.5")
        #expect(ModelName.formatName("claude-haiku-4-5/") != "")
    }

    // MARK: Claude models

    @Test func formatsClaudeModels() {
        #expect(ModelName.formatName("claude-sonnet-4-5") == "Sonnet 4.5")
        #expect(ModelName.formatName("claude-sonnet-4") == "Sonnet 4")
        #expect(ModelName.formatName("claude-sonnet-5-5") == "Sonnet 5.5")
        #expect(ModelName.formatName("claude-opus-4-1") == "Opus 4.1")
    }

    @Test func formatsMythosClassModels() {
        #expect(ModelName.formatName("claude-fable-5") == "Fable 5")
        #expect(ModelName.formatName("claude-fable-5-1") == "Fable 5.1")
        #expect(ModelName.formatName("claude-mythos-5") == "Mythos 5")
        #expect(ModelName.formatName("claude-mythos-5-1") == "Mythos 5.1")
        #expect(ModelName.formatName("claude-fable-5-2") == "Fable 5.2")
        #expect(ModelName.formatName("claude-mythos-5-2") == "Mythos 5.2")
    }

    // MARK: GLM models

    @Test func preservesUppercaseGlmBranding() {
        #expect(ModelName.formatName("glm-5.3-flash") == "GLM 5.3 Flash")
    }

    // MARK: GPT models

    @Test func formatsGptModels() {
        #expect(ModelName.formatName("gpt-5-pro") == "GPT-5 Pro")
        #expect(ModelName.formatName("gpt-4o") == "GPT-4o")
        #expect(ModelName.formatName("gpt-4o-mini") == "GPT-4o Mini")
        #expect(ModelName.formatName("gpt-6-astra") == "GPT-6 Astra")
    }

    @Test func formatsCodexModels() {
        #expect(ModelName.formatName("gpt-5.3-codex") == "Codex 5.3")
        #expect(ModelName.formatName("gpt-5.2-codex") == "Codex 5.2")
        #expect(ModelName.formatName("gpt-5.1-codex-mini") == "Codex Mini 5.1")
        #expect(ModelName.formatName("gpt-5.1-codex-max") == "Codex Max 5.1")
    }

    @Test func ignoresDateSuffixesOnCodexModels() {
        #expect(ModelName.formatName("gpt-5.1-codex-max-2025-12-01") == "Codex Max 5.1")
        #expect(ModelName.formatName("gpt-5.3-codex-2025-06-15") == "Codex 5.3")
    }

    @Test func preservesUnknownCodexQualifiers() {
        #expect(ModelName.formatName("gpt-5.3-codex-preview") == "Codex Preview 5.3")
        #expect(ModelName.formatName("gpt-5.3-codex-preview-2") == "Codex Preview 2 5.3")
    }

    @Test func formatsCodexSparkModels() {
        #expect(ModelName.formatName("gpt-5.3-codex-spark") == "Spark 5.3")
    }

    // MARK: Gemini models

    @Test func formatsGeminiModels() {
        #expect(ModelName.formatName("gemini-2-0-flash-exp") == "Gemini 2.0 Flash Exp")
        #expect(ModelName.formatName("gemini-3.5-flash") == "Gemini 3.5 Flash")
        #expect(ModelName.formatName("gemini-3.1-pro-preview") == "Gemini 3.1 Pro Preview")
    }

    // MARK: DeepSeek models

    @Test func preservesDeepSeekBrandingAndUppercasesVersionTags() {
        #expect(ModelName.formatName("deepseek-v4-pro") == "DeepSeek V4 Pro")
        #expect(ModelName.formatName("deepseek-v4-flash") == "DeepSeek V4 Flash")
        #expect(ModelName.formatName("deepseek-r1") == "DeepSeek R1")
        #expect(ModelName.formatName("deepseek-chat") == "DeepSeek Chat")
    }

    @Test func stripsProviderPrefixForGatewayScopedDeepSeek() {
        #expect(ModelName.formatName("deepseek/deepseek-v4-pro") == "DeepSeek V4 Pro")
    }

    @Test func colonSuffixedOllamaDeepSeekKeepsBrandingAndSize() {
        #expect(ModelName.formatName("deepseek-r1:8b") == "DeepSeek R1 (8B)")
        #expect(ModelName.formatName("deepseek-coder:6.7b") == "DeepSeek Coder (6.7B)")
    }

    // MARK: Ollama models

    @Test func formatsLlamaModelsWithSize() {
        #expect(ModelName.formatName("llama3.2:7b") == "Llama 3.2 (7B)")
        #expect(ModelName.formatName("llama3.2:13b") == "Llama 3.2 (13B)")
        #expect(ModelName.formatName("qwen2.5:7b") == "Qwen 2.5 (7B)")
        #expect(ModelName.formatName("codellama:7b") == "Codellama (7B)")
        #expect(ModelName.formatName("codellama:13b") == "Codellama (13B)")
        #expect(ModelName.formatName("fooBar2x3.5:7b") == "FooBar 2x 3.5 (7B)")
        #expect(ModelName.formatName("llama3") == "Llama3")
    }

    @Test func providerPrefixedOllamaIdsKeepTheirSizeTag() {
        #expect(ModelName.display("ollama:llama3.2:7b") == "Llama 3.2 (7B)")
    }

    // MARK: Bedrock models

    @Test func formatsBedrockModels() {
        #expect(ModelName.formatName("global.anthropic.claude-sonnet-4-5-20250929-v1:0") == "Sonnet 4.5")
        #expect(ModelName.formatName("us.anthropic.claude-opus-4-20250514-v1:0") == "Opus 4")
        #expect(ModelName.formatName("anthropic.claude-3-5-sonnet-20240620-v1:0") == "Sonnet 3.5")
        #expect(ModelName.formatName("amazon.titan-text-premier-v1:0") == "Titan Text Premier")
    }

    @Test func providerPrefixedBedrockIdsParseTheSame() {
        #expect(ModelName.display("bedrock:global.anthropic.claude-sonnet-4-5-20250929-v1:0") == "Sonnet 4.5")
    }
}
