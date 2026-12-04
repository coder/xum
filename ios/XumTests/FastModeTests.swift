import Testing
@testable import Xum

/// Fast/Ultrafast availability and the Agents page speed edits, ported from
/// fastModeServiceTier.test.ts and TasksSection's sub-agent speed rules.
@MainActor
struct FastModeTests {
    private static let configured: JSONValue = ["apiKeySet": true, "isEnabled": true, "isConfigured": true]

    private func routing(_ providers: JSONValue, priority: [String] = ["direct"]) -> ProviderRouting {
        ProviderRouting(providers: providers, config: ["routePriority": .array(priority.map { .string($0) })])
    }

    @Test func openaiOffersFastOnDirectAndGatewaysButUltrafastOnlyOnResponses() {
        let direct = routing(["openai": Self.configured])
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: direct) == .openai)
        #expect(FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: direct))
        #expect(FastMode.ultrafastAvailable("openai:gpt-6.2-astra-2026-11-17", routing: direct))
        #expect(!FastMode.ultrafastAvailable("openai:gpt-6-luna", routing: direct))
        let chat = routing(["openai": Self.configured.mergePatched(with: ["wireFormat": "chatCompletions"])])
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: chat) == .openai)
        #expect(!FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: chat))
        for gateway in ["openrouter", "github-copilot"] {
            let r = routing(["openai": Self.configured, gateway: Self.configured], priority: [gateway, "direct"])
            #expect(FastMode.provider("openai:gpt-6.1-sol", routing: r) == .openai, "\(gateway)")
            #expect(!FastMode.ultrafastAvailable("openai:gpt-6.1-sol", routing: r), "\(gateway)")
        }
        // A config without the shared preference's write target hides Fast.
        #expect(FastMode.provider("openai:gpt-6.1-sol", routing: routing(["anthropic": Self.configured])) == nil)
    }

    @Test func coderUsesTheInstanceTypeForTheTier() {
        func r(_ type: String?) -> ProviderRouting {
            routing(["openai": ["apiKeySet": false, "isEnabled": true, "isConfigured": false],
                     "coder": ["apiKeySet": false, "isEnabled": true, "isConfigured": true,
                               "discoveredProviders": type.map { t -> JSONValue in [["name": "prod", "type": .string(t)]] } ?? [],
                               "models": [["id": "prod/gpt-6.1-sol", "mappedToModel": "openai:gpt-6.1-sol"]]]],
                    priority: ["coder", "direct"])
        }
        #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r("openai")) == .openai)
        #expect(FastMode.ultrafastAvailable("coder:prod/gpt-6.1-sol", routing: r("openai")))
        #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r("openai-compat")) == .openai)
        #expect(!FastMode.ultrafastAvailable("coder:prod/gpt-6.1-sol", routing: r("openai-compat")))
        for type in ["anthropic", "google", nil] {
            #expect(FastMode.provider("coder:prod/gpt-6.1-sol", routing: r(type)) == nil, "\(type ?? "unknown")")
        }
    }

    @Test func anthropicFastNeedsADocumentedModelOnTheFirstPartyAPI() {
        let direct = routing(["anthropic": Self.configured])
        for model in ["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5", "claude-opus-5"] {
            #expect(FastMode.provider("anthropic:\(model)", routing: direct) == .anthropic, "\(model)")
        }
        for model in ["claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-5", "claude-fable-5-1"] {
            #expect(FastMode.provider("anthropic:\(model)", routing: direct) == nil, "\(model)")
        }
        func with(_ patch: JSONValue) -> FastMode.Provider? {
            FastMode.provider("anthropic:claude-opus-5-5", routing: routing(["anthropic": Self.configured.mergePatched(with: patch)]))
        }
        #expect(with(["baseUrl": "https://api.anthropic.com/v1/"]) == .anthropic)
        #expect(with(["baseUrl": "https://llm-proxy.example.com/anthropic"]) == nil)
        #expect(with(["baseUrl": "https://api.anthropic.com", "baseUrlResolved": "https://proxy.example"]) == nil)
        #expect(with(["disableBetaFeatures": true]) == nil)
        let viaOpenRouter = routing(["anthropic": Self.configured, "openrouter": Self.configured], priority: ["openrouter", "direct"])
        #expect(FastMode.provider("anthropic:claude-opus-5-5", routing: viaOpenRouter) == nil)
        #expect(!FastMode.ultrafastAvailable("anthropic:claude-opus-5-5", routing: direct))
    }

    @Test func xaiFastIsDirectOnlyForFrontierGrok() {
        #expect(FastMode.provider("xai:grok-4.7", routing: routing(["xai": Self.configured])) == .xai)
        #expect(FastMode.provider("xai:grok-code-fast-1", routing: routing(["xai": Self.configured])) == nil)
        let viaOpenRouter = routing(["xai": Self.configured, "openrouter": Self.configured], priority: ["openrouter", "direct"])
        #expect(FastMode.provider("xai:grok-4.7", routing: viaOpenRouter) == nil)
    }

    @Test func settingsCardsOfferSpeedOnlyWhereItIsSent() {
        // A deferred model (Exec sub-agent card without a model) offers Fast but not Ultrafast.
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: nil, routing: routing(["openai": Self.configured])) == false)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "openai:gpt-6.1-sol", routing: routing(["openai": Self.configured])) == true)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "google:gemini-4-neon", routing: routing(["openai": Self.configured])) == nil)
        #expect(AgentDefaultsDetailView.ultrafastOffer(model: "openai:gpt-6.1-sol", routing: ProviderRouting(providers: nil, config: nil)) == nil)
    }

    @Test func aSpeedEqualToTheInheritedOneStaysSparse() {
        let bases = ["explore": "exec"]
        var d: JSONValue = ["exec": ["subagent": ["serviceTier": "priority"]]]
        let inherited = AgentDefaults.inheritedSubagentSpeed(d, "explore", bases: bases)
        #expect(inherited == "priority")
        #expect(AgentDefaults.speedSelection(AgentDefaults.entry(d, "explore")["serviceTier"]?.string ?? inherited, ultrafast: false) == "priority")
        // Off under a Fast base saves Standard; Fast again clears the field.
        d = AgentDefaults.setServiceTier(d, "explore", "default", inherited: inherited)
        #expect(d["explore"]?["serviceTier"]?.string == "default")
        d = AgentDefaults.setServiceTier(d, "explore", "priority", inherited: inherited)
        #expect(d["explore"] == nil)
        // Without a base speed, Standard is the inherited value; a cycle ends the walk.
        #expect(AgentDefaults.inheritedSubagentSpeed(["a": ["enabled": true]], "a", bases: ["a": "b", "b": "a"]) == nil)
        #expect(AgentDefaults.setServiceTier(nil, "explore", "default", inherited: nil)["explore"] == nil)
        // An Ultrafast pick the model cannot send reads as Standard.
        #expect(AgentDefaults.speedSelection("ultrafast", ultrafast: false) == "default")
    }

    @Test func theExecSubagentSpeedClearsOnOffAndWithItsReasoning() {
        var d = AgentDefaults.setSubagentServiceTier(nil, "ultrafast")
        #expect(d["exec"]?["subagent"]?["serviceTier"]?.string == "ultrafast")
        #expect(AgentDefaults.setSubagentServiceTier(d, "default")["exec"] == nil)
        d = AgentDefaults.setSubagent(d, "exec", field: "thinkingLevel", "high")
        d = AgentDefaults.setSubagent(d, "exec", field: "thinkingLevel", AgentDefaults.inherit)
        #expect(d["exec"] == nil)
        let entry = AgentDefaults.setServiceTier(["explore": ["thinkingLevel": "high"]], "explore", "priority", inherited: nil)
        #expect(AgentDefaults.setThinking(entry, "explore", AgentDefaults.inherit)["explore"] == nil)
    }
}
